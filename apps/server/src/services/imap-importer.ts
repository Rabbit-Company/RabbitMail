import { ImapFlow } from "imapflow";
import { resolveAllowedMailHost } from "@rabbitmail/smtp";
import type { VaultRegistration } from "@rabbitmail/protocol";
import type { ImapImport, ImapImportFolder, ImapImportRepository } from "../database/imap-import-repository.ts";
import { ImapMailboxError, normalizeFlags, type ImapMailboxStore } from "../imap/mailbox-store.ts";
import type { MailServerSettings } from "../mail/types.ts";
import { StorageQuotaExceededError } from "./quota-service.ts";

export interface SourceFolder {
	path: string;
	delimiter: string;
	specialUse: string | null;
	selectable: boolean;
}

export interface SourceMessage {
	uid: number;
	size: number;
	flags: string[];
	internalDate: Date | null;
}

export interface SourceConnection {
	folders(): Promise<SourceFolder[]>;
	open(path: string): Promise<{ uidValidity: string; uidNext: number; exists: number }>;
	messages(range: string): Promise<SourceMessage[]>;
	download(uid: number, maxBytes: number): Promise<Uint8Array | null>;
	close(): Promise<void>;
}

export type SourceConnector = (server: MailServerSettings, password: string, maxBytes: number) => Promise<SourceConnection>;

export interface ImportProgress {
	phase: "connecting" | "importing" | "finished";
	folder: string;
	folderIndex: number;
	folderCount: number;
	done: number;
	total: number;
	imported: number;
	skipped: number;
	flagsUpdated: number;
	error: string | null;
}

export interface ImportAccount {
	id: string;
	vaultRegistration: VaultRegistration;
}

export interface ImapImporterOptions {
	repository: ImapImportRepository;
	store: ImapMailboxStore;
	connect: SourceConnector;
	findAccount: (accountId: string) => Promise<ImportAccount | null>;
	password: (accountId: string, importId: string, secret: string) => Promise<string>;
	maxMessageBytes: () => number;
}

const SPECIAL_TARGETS: Record<string, string> = {
	"\\Inbox": "INBOX",
	"\\Sent": "Sent",
	"\\Drafts": "Drafts",
	"\\Junk": "Junk",
	"\\Trash": "Trash",
	"\\Archive": "Archive",
};

const NAMED_TARGETS: Array<[RegExp, string]> = [
	[/^(?:sent|sent items|sent messages|sent mail|gesendet|poslano)$/iu, "Sent"],
	[/^(?:drafts?|entw(?:u|ü)rfe|osnutki)$/iu, "Drafts"],
	[/^(?:junk|spam|junk e-?mail|bulk mail|ne(?:z|ž)elena po(?:s|š)ta)$/iu, "Junk"],
	[/^(?:trash|deleted|deleted items|deleted messages|bin|papierkorb|smeti)$/iu, "Trash"],
	[/^(?:archives?|archiv|arhiv)$/iu, "Archive"],
];

const PROGRESS_SAVE_EVERY = 25;
const FETCH_BATCH = 5000;

export function targetFolder(folder: SourceFolder): string {
	if (folder.path.toUpperCase() === "INBOX") {
		return "INBOX";
	}

	if (folder.specialUse && SPECIAL_TARGETS[folder.specialUse]) {
		return SPECIAL_TARGETS[folder.specialUse]!;
	}

	const delimiter = folder.delimiter || "/";
	let parts = folder.path.split(delimiter).filter(Boolean);

	if (parts.length > 1 && parts[0]!.toUpperCase() === "INBOX") {
		parts = parts.slice(1);
	}

	if (parts.length === 1) {
		const named = NAMED_TARGETS.find(([pattern]) => pattern.test(parts[0]!));

		if (named) {
			return named[1];
		}
	}

	const name = parts
		.map((part) => part.replace(/[\x00-\x1f\x7f%*"\\/]/gu, "_").trim() || "_")
		.join("/")
		.slice(0, 200);
	return name || "Imported";
}

export function importableFlags(flags: string[]): string[] {
	const kept = flags.filter((flag) => flag.toLowerCase() !== "\\recent" && /^\\?[A-Za-z0-9$_.-]{1,64}$/u.test(flag));

	try {
		return normalizeFlags(kept.filter((flag) => !flag.startsWith("\\") || /^\\(?:answered|flagged|deleted|seen|draft)$/iu.test(flag))).slice(0, 50);
	} catch {
		return [];
	}
}

function folderOrder(folder: SourceFolder): number {
	const target = targetFolder(folder);
	return target === "INBOX"
		? 0
		: target === "Sent"
			? 1
			: target === "Archive"
				? 2
				: target === "Drafts"
					? 3
					: target === "Junk"
						? 5
						: target === "Trash"
							? 6
							: 4;
}

async function digest(raw: Uint8Array): Promise<string> {
	const copy = new Uint8Array(raw.byteLength);
	copy.set(raw);
	return Buffer.from(await crypto.subtle.digest("SHA-256", copy)).toString("hex");
}

export function connectImap(allowPrivateHosts: boolean, tls: { rejectUnauthorized?: boolean } = {}): SourceConnector {
	return async (server, password, maxBytes) => {
		const resolved = await resolveAllowedMailHost(server.host, allowPrivateHosts);
		const client = new ImapFlow({
			host: resolved.address,
			port: server.port,
			secure: server.security === "tls",
			doSTARTTLS: server.security === "starttls",
			auth: { user: server.username, pass: password },
			logger: false,
			disableAutoIdle: true,
			connectionTimeout: 15_000,
			greetingTimeout: 15_000,
			socketTimeout: 120_000,
			maxLineLength: 1024 * 1024,
			maxLiteralSize: maxBytes + 1,
			maxResponseSize: Math.max(maxBytes, 16 * 1024 * 1024) + 1024 * 1024,
			tls: {
				rejectUnauthorized: tls.rejectUnauthorized ?? true,
				...(resolved.servername && { servername: resolved.servername }),
			},
		});
		await client.connect();

		return {
			async folders() {
				return (await client.list()).map((entry) => ({
					path: entry.path,
					delimiter: entry.delimiter ?? "/",
					specialUse: entry.specialUse ?? null,
					selectable: !entry.flags.has("\\Noselect") && !entry.flags.has("\\NonExistent"),
				}));
			},
			async open(path) {
				const mailbox = await client.mailboxOpen(path, { readOnly: true });
				return { uidValidity: mailbox.uidValidity.toString(), uidNext: mailbox.uidNext, exists: mailbox.exists };
			},
			async messages(range) {
				if (!client.mailbox || client.mailbox.exists === 0) {
					return [];
				}

				const fetched = await client.fetchAll(range, { uid: true, size: true, flags: true, internalDate: true }, { uid: true });
				return fetched.map((message) => ({
					uid: message.uid,
					size: message.size ?? 0,
					flags: [...(message.flags ?? [])],
					internalDate: message.internalDate ? new Date(message.internalDate) : null,
				}));
			},
			async download(uid, limit) {
				const fetched = await client.fetchOne(String(uid), { source: { maxLength: limit + 1 } }, { uid: true });
				return fetched && fetched.source ? new Uint8Array(fetched.source) : null;
			},
			async close() {
				if (!client.isClosed) {
					await client.logout().catch(() => client.close());
				}
			},
		};
	};
}

export class ImapImporter {
	readonly #options: ImapImporterOptions;
	readonly #progress = new Map<string, ImportProgress>();
	readonly #cancelled = new Set<string>();

	constructor(options: ImapImporterOptions) {
		this.#options = options;
	}

	progress(accountId: string): ImportProgress | null {
		return this.#progress.get(accountId) ?? null;
	}

	running(accountId: string): boolean {
		return this.#progress.get(accountId)?.phase === "connecting" || this.#progress.get(accountId)?.phase === "importing";
	}

	cancel(accountId: string): void {
		if (this.running(accountId)) {
			this.#cancelled.add(accountId);
		}
	}

	async test(server: MailServerSettings, password: string): Promise<number> {
		const connection = await this.#options.connect(server, password, this.#options.maxMessageBytes());

		try {
			return (await connection.folders()).filter((folder) => folder.selectable).length;
		} finally {
			await connection.close();
		}
	}

	start(accountId: string): Promise<void> {
		if (this.running(accountId)) {
			throw new Error("An import is already running");
		}

		const progress: ImportProgress = {
			phase: "connecting",
			folder: "",
			folderIndex: 0,
			folderCount: 0,
			done: 0,
			total: 0,
			imported: 0,
			skipped: 0,
			flagsUpdated: 0,
			error: null,
		};
		this.#progress.set(accountId, progress);
		this.#cancelled.delete(accountId);
		return this.#run(accountId, progress);
	}

	async #run(accountId: string, progress: ImportProgress): Promise<void> {
		const repository = this.#options.repository;
		const settings = await repository.get(accountId);
		const secret = await repository.secret(accountId);
		let error: string | null = null;

		if (!settings || !secret) {
			progress.phase = "finished";
			progress.error = "No import is set up";
			return;
		}

		await repository.markStarted(settings.id);
		let connection: SourceConnection | undefined;

		try {
			const account = await this.#options.findAccount(accountId);

			if (!account) {
				throw new Error("The account no longer exists");
			}

			const password = await this.#options.password(accountId, settings.id, secret.secret);
			connection = await this.#options.connect(settings, password, this.#options.maxMessageBytes());
			const folders = (await connection.folders())
				.filter((folder) => folder.selectable)
				.filter((folder) => settings.includeJunk || !["Junk", "Trash"].includes(targetFolder(folder)))
				.sort((left, right) => folderOrder(left) - folderOrder(right) || left.path.localeCompare(right.path));
			const saved = new Map((await repository.folders(settings.id)).map((folder) => [folder.source, folder]));
			progress.phase = "importing";
			progress.folderCount = folders.length;

			for (const [index, folder] of folders.entries()) {
				if (this.#cancelled.has(accountId)) {
					throw new Error("The import was stopped");
				}

				progress.folder = folder.path;
				progress.folderIndex = index + 1;
				await this.#importFolder(account, settings, connection, folder, saved.get(folder.path), progress);
			}

			if (this.#cancelled.has(accountId)) {
				throw new Error("The import was stopped");
			}
		} catch (failure) {
			error =
				failure instanceof StorageQuotaExceededError
					? "The storage limit of this mailbox has been reached"
					: failure instanceof Error
						? failure.message
						: "The import failed";
		} finally {
			await connection?.close().catch(() => undefined);
			progress.phase = "finished";
			progress.error = error;
			this.#cancelled.delete(accountId);
			await repository.markFinished(settings.id, error).catch(() => undefined);
		}
	}

	async #importFolder(
		account: ImportAccount,
		settings: ImapImport,
		connection: SourceConnection,
		folder: SourceFolder,
		saved: ImapImportFolder | undefined,
		progress: ImportProgress,
	): Promise<void> {
		const repository = this.#options.repository;
		const store = this.#options.store;
		const target = targetFolder(folder);

		if (!(await store.mailbox(account.id, target))) {
			await store.createMailbox(account.id, target).catch((error: unknown) => {
				if (!(error instanceof ImapMailboxError)) {
					throw error;
				}
			});
		}

		const opened = await connection.open(folder.path);
		const state: ImapImportFolder =
			saved && saved.uidValidity === opened.uidValidity
				? { ...saved, target, total: opened.exists }
				: { source: folder.path, target, uidValidity: opened.uidValidity, lastUid: 0, total: opened.exists, imported: 0, skipped: 0 };

		if (state.lastUid > 0) {
			progress.flagsUpdated += await this.#syncFlags(account.id, settings.id, connection, state);
		}

		const fresh =
			!opened.uidNext || state.lastUid + 1 < opened.uidNext
				? (await connection.messages(`${state.lastUid + 1}:*`)).filter((message) => message.uid > state.lastUid)
				: [];
		fresh.sort((left, right) => left.uid - right.uid);
		progress.total += fresh.length;
		const maxBytes = this.#options.maxMessageBytes();
		let sinceSave = 0;

		for (const message of fresh) {
			if (this.#cancelled.has(account.id)) {
				break;
			}

			await this.#importMessage(account, settings.id, connection, folder.path, target, state, message, maxBytes, progress);
			state.lastUid = message.uid;
			progress.done += 1;
			sinceSave += 1;

			if (sinceSave >= PROGRESS_SAVE_EVERY) {
				await repository.saveFolder(settings.id, state);
				sinceSave = 0;
			}
		}

		await repository.saveFolder(settings.id, state);
	}

	async #importMessage(
		account: ImportAccount,
		importId: string,
		connection: SourceConnection,
		source: string,
		target: string,
		state: ImapImportFolder,
		message: SourceMessage,
		maxBytes: number,
		progress: ImportProgress,
	): Promise<void> {
		const skip = () => {
			state.skipped += 1;
			progress.skipped += 1;
		};

		if (message.size > maxBytes || message.flags.some((value) => value.toLowerCase() === "\\deleted")) {
			skip();
			return;
		}

		const raw = await connection.download(message.uid, maxBytes);

		if (!raw || raw.byteLength > maxBytes) {
			raw?.fill(0);
			skip();
			return;
		}

		try {
			const hash = await digest(raw);

			if (await this.#options.repository.known(account.id, hash)) {
				skip();
				return;
			}

			const flags = importableFlags(message.flags);
			const stored = await this.#options.store.append(account.id, account.vaultRegistration, target, raw, flags, message.internalDate ?? new Date());
			await this.#options.repository.remember(account.id, hash, stored.recordId, importId, source, state.uidValidity, message.uid, flags);
			state.imported += 1;
			progress.imported += 1;
		} finally {
			raw.fill(0);
		}
	}

	async #syncFlags(accountId: string, importId: string, connection: SourceConnection, state: ImapImportFolder): Promise<number> {
		const known = new Map((await this.#options.repository.imported(importId, state.source, state.uidValidity)).map((message) => [message.uid, message]));

		if (known.size === 0) {
			return 0;
		}

		let updated = 0;

		for (let start = 1; start <= state.lastUid; start += FETCH_BATCH) {
			const end = Math.min(state.lastUid, start + FETCH_BATCH - 1);

			for (const message of await connection.messages(`${start}:${end}`)) {
				const previous = known.get(message.uid);

				if (!previous) {
					continue;
				}

				const current = importableFlags(message.flags);
				const added = current.filter((value) => !previous.flags.includes(value));
				const removed = previous.flags.filter((value) => !current.includes(value));

				if (added.length === 0 && removed.length === 0) {
					continue;
				}

				await this.#options.store.changeFlags(accountId, [previous.recordId], added, removed);
				await this.#options.repository.updateFlags(accountId, previous.recordId, current);
				updated += 1;
			}
		}

		return updated;
	}
}
