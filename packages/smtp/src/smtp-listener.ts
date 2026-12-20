import type { Socket } from "bun";
import { Duplex } from "node:stream";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import type { MemoryBudget } from "./memory-budget.ts";
import type { InboundRateLimiter } from "./inbound-rate-limit.ts";
import { SmtpSession } from "./smtp-session.ts";
import { parseProxyHeader } from "./proxy-protocol.ts";
import type { InboundHandler, MailSubmission } from "./types.ts";

interface SmtpSocketData {
	session?: SmtpSession;
	pending: Promise<void>;
	remoteAddress: string;
	counted: boolean;
	addressCounted: boolean;
	upgraded: boolean;
	proxyHeader?: Buffer;
	bridge?: Duplex;
	secure?: TLSSocket;
}

export interface SmtpTlsMaterial {
	key: string;
	cert: string;
}

export interface SmtpListenerOptions {
	hostname: string;
	port: number;
	serverName: string;
	maxMessageBytes: number;
	maxRecipients: number;
	maxConnections?: number;
	maxConnectionsPerIp?: number;
	idleTimeoutSeconds?: number;
	tls?: () => SmtpTlsMaterial | undefined;
	implicitTls?: boolean;
	submission?: MailSubmission;
	trustedProxy?: (address: string) => boolean;
	onConnection?: (remoteAddress: string) => void;
	memory?: MemoryBudget;
	rateLimit?: InboundRateLimiter;
}

export function startSmtpListener(inbound: InboundHandler, options: SmtpListenerOptions) {
	let connections = 0;
	const connectionsByAddress = new Map<string, number>();
	const idleTimeoutSeconds = options.idleTimeoutSeconds ?? 300;
	let cached: { material: SmtpTlsMaterial; context: SecureContext } | undefined;

	function secureContext(): SecureContext | undefined {
		const material = options.tls?.();

		if (!material) {
			return undefined;
		}

		if (cached?.material.cert !== material.cert || cached.material.key !== material.key) {
			cached = { material, context: createSecureContext(material) };
		}

		return cached.context;
	}

	function acceptImplicit(socket: Socket<SmtpSocketData>, remoteAddress: string, initial: Uint8Array): void {
		const context = secureContext();

		if (!context) {
			socket.end();
			return;
		}

		const bridge = new Duplex({
			read() {
				if (socket.readyState > 0) {
					socket.resume();
				}
			},
			write(chunk: Buffer, _encoding, callback) {
				if (socket.readyState > 0) {
					socket.write(chunk);
				}

				callback();
			},
			final(callback) {
				socket.end();
				callback();
			},
		});

		if (initial.length > 0) {
			bridge.push(Buffer.from(initial));
		}

		const secure = new TLSSocket(bridge, { isServer: true, secureContext: context });
		socket.data.bridge = bridge;
		socket.data.secure = secure;
		const session = new SmtpSession(
			inbound,
			{
				write: (value) => {
					if (!secure.destroyed) {
						secure.write(value);
					}
				},
				close: () => {
					secure.end();
				},
			},
			{
				hostname: options.serverName,
				maxMessageBytes: options.maxMessageBytes,
				maxRecipients: options.maxRecipients,
				remoteAddress,
				implicitTls: true,
				...(options.submission && { submission: options.submission }),
				...(options.memory && { memory: options.memory }),
				...(options.rateLimit && { rateLimit: options.rateLimit }),
			},
		);
		socket.data.session = session;
		let pending = Promise.resolve();
		secure.on("secure", () => {
			session.start();
		});
		secure.on("data", (chunk: Buffer) => {
			const input = Uint8Array.from(chunk);
			secure.pause();
			pending = pending
				.then(() => session.receive(input))
				.catch(() => {
					secure.end("451 4.3.0 Internal processing failure\r\n");
				})
				.finally(() => {
					if (!secure.destroyed) {
						secure.resume();
					}
				});
		});
		secure.on("error", () => {
			socket.end();
		});
		secure.on("close", () => {
			socket.end();
		});
	}

	function receive(socket: Socket<SmtpSocketData>, data: Buffer): void {
		const input = Uint8Array.from(data);
		socket.pause();
		socket.data.pending = socket.data.pending
			.then(() => socket.data.session?.receive(input))
			.catch(() => {
				socket.write("451 4.3.0 Internal processing failure\r\n");
				socket.end();
			})
			.finally(() => {
				if (socket.readyState > 0) {
					socket.resume();
				}
			});
	}

	function accept(socket: Socket<SmtpSocketData>, remoteAddress: string, initial: Uint8Array = new Uint8Array()): void {
		const addressConnections = connectionsByAddress.get(remoteAddress) ?? 0;

		if (addressConnections >= (options.maxConnectionsPerIp ?? 20)) {
			if (!options.implicitTls) {
				socket.write("421 4.3.2 Too many concurrent connections\r\n");
			}

			socket.end();
			return;
		}

		options.onConnection?.(remoteAddress);
		connectionsByAddress.set(remoteAddress, addressConnections + 1);
		socket.data.remoteAddress = remoteAddress;
		socket.data.addressCounted = true;
		socket.timeout(idleTimeoutSeconds);

		if (options.implicitTls) {
			acceptImplicit(socket, remoteAddress, initial);
			return;
		}

		let active: Socket<SmtpSocketData> = socket;
		const session = new SmtpSession(
			inbound,
			{
				write: (value) => {
					active.write(value);
				},
				close: () => {
					active.end();
				},
				startTls: () => {
					const material = options.tls?.();

					if (!material) {
						socket.end();
						return;
					}

					socket.data.upgraded = true;
					const [, secure] = socket.upgradeTLS<SmtpSocketData>({
						data: {
							session,
							pending: socket.data.pending,
							remoteAddress,
							counted: false,
							addressCounted: false,
							upgraded: false,
						},
						tls: material,
						socket: {
							data: receive,
							timeout(upgraded) {
								upgraded.write("421 4.4.2 Idle timeout\r\n");
								upgraded.end();
							},
							error(_upgraded, error) {
								console.error("Inbound SMTP TLS connection failed", error);
							},
							close(upgraded) {
								upgraded.data.session?.end();
							},
						},
					});
					secure.timeout(idleTimeoutSeconds);
					active = secure;
				},
			},
			{
				hostname: options.serverName,
				maxMessageBytes: options.maxMessageBytes,
				maxRecipients: options.maxRecipients,
				remoteAddress,
				tlsAvailable: secureContext() !== undefined,
				...(options.submission && { submission: options.submission }),
				...(options.memory && { memory: options.memory }),
				...(options.rateLimit && { rateLimit: options.rateLimit }),
			},
		);
		socket.data.session = session;
		session.start();
	}

	return Bun.listen<SmtpSocketData>({
		hostname: options.hostname,
		port: options.port,
		socket: {
			open(socket) {
				const remoteAddress = socket.remoteAddress;
				socket.data = {
					pending: Promise.resolve(),
					remoteAddress,
					counted: false,
					addressCounted: false,
					upgraded: false,
				};

				if (connections >= (options.maxConnections ?? 1000)) {
					if (!options.implicitTls) {
						socket.write("421 4.3.2 Too many concurrent connections\r\n");
					}

					socket.end();
					return;
				}

				connections += 1;
				socket.data.counted = true;

				if (options.trustedProxy?.(remoteAddress)) {
					socket.data.proxyHeader = Buffer.alloc(0);
					socket.timeout(10);
					return;
				}

				accept(socket, remoteAddress);
			},
			data(socket, data) {
				if (socket.data.proxyHeader) {
					const buffer = Buffer.concat([socket.data.proxyHeader, data]);
					const header = parseProxyHeader(buffer);

					if (header.status === "incomplete") {
						socket.data.proxyHeader = buffer;
						return;
					}

					delete socket.data.proxyHeader;

					if (header.status === "invalid") {
						socket.end();
						return;
					}

					const rest = buffer.subarray(header.consumed);

					if (options.implicitTls) {
						accept(socket, header.address ?? socket.remoteAddress, rest);
						return;
					}

					accept(socket, header.address ?? socket.remoteAddress);

					if (rest.length === 0) {
						return;
					}

					data = Buffer.from(rest);
				}

				if (socket.data.bridge) {
					if (!socket.data.bridge.push(Buffer.from(data))) {
						socket.pause();
					}

					return;
				}

				if (!socket.data.session || socket.data.upgraded) {
					return;
				}

				receive(socket, data);
			},
			timeout(socket) {
				if (socket.data.secure) {
					socket.data.secure.end("421 4.4.2 Idle timeout\r\n");
					socket.end();
					return;
				}

				if (!socket.data.upgraded && socket.data.session) {
					socket.write("421 4.4.2 Idle timeout\r\n");
				}

				socket.end();
			},
			close(socket) {
				socket.data.bridge?.push(null);
				socket.data.secure?.destroy();

				if (!socket.data.upgraded) {
					socket.data.session?.end();
				}

				if (socket.data.counted) {
					connections = Math.max(0, connections - 1);
				}

				if (!socket.data.addressCounted) {
					return;
				}

				const remaining = (connectionsByAddress.get(socket.data.remoteAddress) ?? 1) - 1;

				if (remaining > 0) {
					connectionsByAddress.set(socket.data.remoteAddress, remaining);
				} else {
					connectionsByAddress.delete(socket.data.remoteAddress);
				}
			},
			error(_socket, error) {
				console.error("Inbound SMTP connection failed", error);
			},
		},
	});
}
