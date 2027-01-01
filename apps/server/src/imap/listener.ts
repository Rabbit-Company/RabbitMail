import { createServer, type AddressInfo, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import type { MemoryBudget } from "@rabbitmail/smtp";
import type { AccountRepository } from "../database/account-repository.ts";
import type { AppPasswordRepository } from "../database/app-password-repository.ts";
import type { SecurityLog } from "../services/security-log.ts";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import { parseProxyHeader } from "@rabbitmail/smtp";
import type { SmtpTlsMaterial } from "@rabbitmail/smtp";
import type { ImapMailboxStore } from "./mailbox-store.ts";
import { ImapSession, type ImapAccess, type ImapIdentity } from "./session.ts";

export class StandardMailboxAccess implements ImapAccess {
	readonly #appPasswords: AppPasswordRepository;
	readonly #vaultKeys: VaultKeyRepository;
	readonly #accounts: AccountRepository;
	readonly #securityLog: SecurityLog | undefined;

	constructor(appPasswords: AppPasswordRepository, vaultKeys: VaultKeyRepository, accounts: AccountRepository, securityLog?: SecurityLog) {
		this.#appPasswords = appPasswords;
		this.#vaultKeys = vaultKeys;
		this.#accounts = accounts;
		this.#securityLog = securityLog;
	}

	authenticate(username: string, password: string, remoteAddress?: string): Promise<ImapIdentity | null> {
		return (this.#securityLog ? this.#securityLog.appPasswords(this.#appPasswords, "imap", remoteAddress) : this.#appPasswords).authenticate(
			username,
			password,
		);
	}

	async stillAllowed(identity: ImapIdentity): Promise<boolean> {
		return identity.passwordId === undefined || (await this.#appPasswords.active(identity.passwordId));
	}

	async open(accountId: string) {
		const [vault, account] = await Promise.all([this.#vaultKeys.unlock(accountId), this.#accounts.findById(accountId)]);
		return vault && account ? { vault, registration: account.vaultRegistration } : null;
	}
}

export interface ImapListenerOptions {
	hostname: string;
	port: number;
	maxMessageBytes: number;
	memory?: MemoryBudget;
	tls: () => SmtpTlsMaterial | undefined;
	maxConnections?: number;
	maxConnectionsPerIp?: number;
	idleTimeoutSeconds?: number;
	idlePollMs?: number;
	accessCheckMs?: number;
	searchWindowDays?: number;
	trustedProxy?: (address: string) => boolean;
}

export interface ImapListener {
	port: number;
	stop(closeActiveConnections?: boolean): void;
}

function plainAddress(value: string | undefined): string {
	return (value ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/iu, "");
}

export async function startImapListener(access: ImapAccess, store: ImapMailboxStore, options: ImapListenerOptions): Promise<ImapListener> {
	let connections = 0;
	const connectionsByAddress = new Map<string, number>();
	const sockets = new Set<Socket>();
	let cached: { material: SmtpTlsMaterial; context: SecureContext } | undefined;

	function secureContext(): SecureContext | undefined {
		const material = options.tls();

		if (!material) {
			return undefined;
		}

		if (cached?.material.cert !== material.cert || cached.material.key !== material.key) {
			cached = { material, context: createSecureContext(material) };
		}

		return cached.context;
	}

	function serve(socket: Socket, remoteAddress: string, initial: Buffer): string | null {
		const context = secureContext();
		const addressConnections = connectionsByAddress.get(remoteAddress) ?? 0;

		if (!context || addressConnections >= (options.maxConnectionsPerIp ?? 50)) {
			socket.destroy();
			return null;
		}

		connectionsByAddress.set(remoteAddress, addressConnections + 1);
		const bridge = new Duplex({
			read() {
				socket.resume();
			},
			write(chunk: Buffer, _encoding, callback) {
				socket.write(chunk, callback);
			},
			final(callback) {
				socket.end();
				callback();
			},
		});

		if (initial.length > 0) {
			bridge.push(initial);
		}

		socket.on("data", (chunk: Buffer) => {
			if (!bridge.push(chunk)) {
				socket.pause();
			}
		});
		socket.on("end", () => {
			bridge.push(null);
		});
		const secure = new TLSSocket(bridge, { isServer: true, secureContext: context });
		const session = new ImapSession(
			access,
			store,
			{
				write: (data) => {
					if (!secure.destroyed) {
						secure.write(data);
					}
				},
				close: () => {
					secure.end();
				},
			},
			{
				remoteAddress,
				maxMessageBytes: options.maxMessageBytes,
				...(options.memory && { memory: options.memory }),
				...(options.idlePollMs !== undefined && { idlePollMs: options.idlePollMs }),
				...(options.accessCheckMs !== undefined && { accessCheckMs: options.accessCheckMs }),
				...(options.searchWindowDays !== undefined && {
					searchWindowDays: options.searchWindowDays,
				}),
			},
		);
		let pending = Promise.resolve();
		secure.on("secure", () => {
			session.start();
		});
		secure.on("data", (chunk: Buffer) => {
			const input = Uint8Array.from(chunk);
			secure.pause();
			pending = pending
				.then(() => session.receive(input))
				.catch((error) => {
					console.error("IMAP session failed", error);
					socket.destroy();
				})
				.finally(() => {
					secure.resume();
				});
		});
		secure.on("error", () => {
			socket.destroy();
		});
		socket.on("timeout", () => {
			if (!secure.destroyed) {
				secure.write("* BYE Idle timeout\r\n");
			}

			socket.end();
		});
		socket.on("close", () => {
			session.end();
			secure.destroy();
		});
		socket.setTimeout((options.idleTimeoutSeconds ?? 1800) * 1000);
		return remoteAddress;
	}

	const server = createServer((socket) => {
		const socketAddress = plainAddress(socket.remoteAddress);
		let countedAddress: string | null = null;

		if (connections >= (options.maxConnections ?? 2000)) {
			socket.destroy();
			return;
		}

		connections += 1;
		sockets.add(socket);
		socket.on("error", () => undefined);
		socket.on("close", () => {
			connections = Math.max(0, connections - 1);
			sockets.delete(socket);

			if (countedAddress === null) {
				return;
			}

			const remaining = (connectionsByAddress.get(countedAddress) ?? 1) - 1;

			if (remaining > 0) {
				connectionsByAddress.set(countedAddress, remaining);
			} else {
				connectionsByAddress.delete(countedAddress);
			}
		});

		if (!options.trustedProxy?.(socketAddress)) {
			countedAddress = serve(socket, socketAddress, Buffer.alloc(0));
			return;
		}

		let buffer = Buffer.alloc(0);
		const expire = () => {
			socket.destroy();
		};
		const collect = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			const header = parseProxyHeader(buffer);

			if (header.status === "incomplete") {
				return;
			}

			socket.off("data", collect);
			socket.off("timeout", expire);
			socket.pause();

			if (header.status === "invalid") {
				socket.destroy();
				return;
			}

			countedAddress = serve(socket, header.address ?? socketAddress, Buffer.from(buffer.subarray(header.consumed)));
			socket.resume();
		};
		socket.setTimeout(10_000);
		socket.on("timeout", expire);
		socket.on("data", collect);
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.hostname, () => {
			server.off("error", reject);
			resolve();
		});
	});
	server.on("error", (error) => {
		console.error("IMAP listener failed", error);
	});

	return {
		port: (server.address() as AddressInfo).port,
		stop(closeActiveConnections = false) {
			server.close();

			if (closeActiveConnections) {
				for (const socket of sockets) {
					socket.destroy();
				}
			}
		},
	};
}
