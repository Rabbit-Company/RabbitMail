import { isKeyword, type VaultRegistration } from "@rabbitmail/protocol";
import type { UnlockedVault } from "@rabbitmail/vault";
import { mailLog, type MemoryBudget } from "@rabbitmail/smtp";
import { StorageQuotaExceededError } from "../services/quota-service.ts";
import { ImapMailboxError, normalizeMailboxName, type ImapMailbox, type ImapMailboxStore, type ImapMessage } from "./mailbox-store.ts";
import { bodyStructure, envelope, extractSection, imapString, parseMime, type MimeNode, type SectionRequest } from "./mime.ts";
import {
	ImapSyntaxError,
	formatImapDate,
	formatSequenceSet,
	inSequenceSet,
	parseImapDate,
	parseSequenceSet,
	tokenText,
	tokenize,
	type ImapToken,
} from "./parser.ts";

export interface ImapIdentity {
	accountId: string;
	email: string;
	passwordId?: string;
}

export interface ImapAccess {
	authenticate(username: string, password: string, remoteAddress?: string): Promise<ImapIdentity | null>;
	open(accountId: string): Promise<{ vault: UnlockedVault; registration: VaultRegistration } | null>;
	stillAllowed?(identity: ImapIdentity): Promise<boolean>;
}

export interface ImapSessionTransport {
	write(data: Buffer): void;
	close(): void;
}

export interface ImapSessionOptions {
	remoteAddress?: string;
	searchWindowDays?: number;
	maxMessageBytes: number;
	idlePollMs?: number;
	accessCheckMs?: number;
	memory?: MemoryBudget;
}

interface Selected {
	mailbox: ImapMailbox;
	readOnly: boolean;
	messages: ImapMessage[];
}

interface LoadedMessage {
	raw: Buffer;
	mime: MimeNode;
}

type Matcher = (message: ImapMessage, sequence: number) => boolean | Promise<boolean>;

class NoError extends Error {}

const SYSTEM_FLAGS = ["\\Answered", "\\Flagged", "\\Deleted", "\\Seen", "\\Draft"];
const CAPABILITIES = "IMAP4rev1 LITERAL+ SASL-IR IDLE NAMESPACE UIDPLUS MOVE SPECIAL-USE UNSELECT ID CHILDREN";
const MAX_LINE_BYTES = 64 * 1024;
const MAX_COMMAND_LITERAL_BYTES = 64 * 1024;
const MAX_AUTH_FAILURES = 3;
const MAX_FLAGS = 50;

function canonicalFlag(value: string): string | null {
	const system = SYSTEM_FLAGS.find((flag) => flag.toLowerCase() === value.toLowerCase());

	if (system) {
		return system;
	}

	if (value.toLowerCase() === "\\recent") {
		return null;
	}

	if (!isKeyword(value)) {
		throw new ImapSyntaxError("Flag is invalid");
	}

	return value;
}

function parseFlags(token: ImapToken | undefined): string[] {
	const items = token?.type === "list" ? token.items : token ? [token] : [];
	const flags = new Set<string>();

	for (const item of items) {
		const flag = canonicalFlag(tokenText(item));

		if (flag) {
			flags.add(flag);
		}
	}

	if (flags.size > MAX_FLAGS) {
		throw new ImapSyntaxError("Too many flags");
	}

	return [...flags];
}

function listPattern(pattern: string): RegExp {
	const source = [...pattern]
		.map((character) => (character === "*" ? ".*" : character === "%" ? "[^/]*" : character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")))
		.join("");
	return new RegExp(`^${source}$`, "u");
}

function sectionRequest(text: string): SectionRequest {
	const match = /^((?:\d+\.)*\d+)?(?:\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME))?(?: \((.*)\))?$/iu.exec(text.trim());

	if (!match || (match[1] && match[2] && !text.includes(`${match[1]}.`))) {
		throw new ImapSyntaxError("Section is invalid");
	}

	const specifier = (match[2] ?? "").toUpperCase() as SectionRequest["specifier"];
	const fields = (match[3] ?? "")
		.split(/\s+/u)
		.map((field) => field.replace(/^"|"$/gu, ""))
		.filter(Boolean);

	if (specifier.startsWith("HEADER.FIELDS") !== (match[3] !== undefined)) {
		throw new ImapSyntaxError("Section is invalid");
	}

	return {
		path: match[1] ? match[1].split(".").map(Number) : [],
		specifier,
		fields,
	};
}

export class ImapSession {
	readonly #access: ImapAccess;
	readonly #store: ImapMailboxStore;
	readonly #transport: ImapSessionTransport;
	readonly #options: ImapSessionOptions;
	#buffer = Buffer.alloc(0);
	#segments: Array<string | Buffer> = [];
	#commandBytes = 0;
	#literalRemaining = 0;
	#literalChunks: Buffer[] = [];
	#literalHeld = 0;
	#continuation: ((line: string) => Promise<void>) | null = null;
	#identity: ImapIdentity | null = null;
	#vault: UnlockedVault | null = null;
	#registration: VaultRegistration | null = null;
	#selected: Selected | null = null;
	#authFailures = 0;
	#accessCheckedAt = 0;
	#idleTimer: ReturnType<typeof setInterval> | null = null;
	#refreshQueue: Promise<void> = Promise.resolve();
	#closed = false;

	constructor(access: ImapAccess, store: ImapMailboxStore, transport: ImapSessionTransport, options: ImapSessionOptions) {
		this.#access = access;
		this.#store = store;
		this.#transport = transport;
		this.#options = options;
	}

	start(): void {
		this.#send(`* OK [CAPABILITY ${CAPABILITIES} AUTH=PLAIN] RabbitMail IMAP ready`);
	}

	end(): void {
		this.#closed = true;
		this.#stopIdle();
		this.#releaseLiterals();
	}

	#releaseLiterals(): void {
		this.#options.memory?.release(this.#literalHeld);
		this.#literalHeld = 0;
	}

	#send(...parts: Array<string | Buffer>): void {
		if (this.#closed) {
			return;
		}

		this.#transport.write(Buffer.concat([...parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)), Buffer.from("\r\n")]));
	}

	#close(): void {
		this.end();
		this.#transport.close();
	}

	async #stillAllowed(): Promise<boolean> {
		const identity = this.#identity;

		if (!identity || !this.#access.stillAllowed || Date.now() - this.#accessCheckedAt < (this.#options.accessCheckMs ?? 30_000)) {
			return true;
		}

		this.#accessCheckedAt = Date.now();

		if (await this.#access.stillAllowed(identity).catch(() => true)) {
			return true;
		}

		mailLog("imap.login", { remote: this.#options.remoteAddress ?? "", user: identity.email, result: "revoked" });
		this.#identity = null;
		this.#send("* BYE Sign-in is no longer valid");
		this.#close();
		return false;
	}

	async receive(data: Uint8Array): Promise<void> {
		if (this.#closed) {
			return;
		}

		this.#buffer = Buffer.concat([this.#buffer, Buffer.from(data)]);

		while (!this.#closed) {
			if (this.#literalRemaining > 0) {
				const take = Math.min(this.#literalRemaining, this.#buffer.length);

				if (take === 0) {
					return;
				}

				this.#literalChunks.push(this.#buffer.subarray(0, take));
				this.#buffer = this.#buffer.subarray(take);
				this.#literalRemaining -= take;

				if (this.#literalRemaining === 0) {
					this.#segments.push(Buffer.concat(this.#literalChunks));
					this.#literalChunks = [];
				}

				continue;
			}

			const newline = this.#buffer.indexOf(10);

			if (newline < 0) {
				if (this.#buffer.length > MAX_LINE_BYTES) {
					this.#send("* BYE Command line is too long");
					this.#close();
				}

				return;
			}

			const rawLine = this.#buffer.subarray(0, newline);
			this.#buffer = this.#buffer.subarray(newline + 1);
			const line = (rawLine.at(-1) === 13 ? rawLine.subarray(0, -1) : rawLine).toString("utf8");

			if (this.#continuation) {
				const handler = this.#continuation;
				this.#continuation = null;
				await handler(line);
				continue;
			}

			const literal = /\{(\d+)(\+?)\}$/u.exec(line);

			if (literal) {
				const size = Number(literal[1]);
				const text = line.slice(0, literal.index);
				const isAppend = /^\S+ APPEND /iu.test(typeof this.#segments[0] === "string" ? this.#segments[0] : text);
				const limit = isAppend && this.#identity ? this.#options.maxMessageBytes : MAX_COMMAND_LITERAL_BYTES;
				this.#segments.push(text);

				if (!Number.isSafeInteger(size) || size > limit || this.#commandBytes + size > this.#options.maxMessageBytes + MAX_COMMAND_LITERAL_BYTES) {
					const tag = /^(\S+)/u.exec(typeof this.#segments[0] === "string" ? this.#segments[0] : "")?.[1] ?? "*";
					this.#segments = [];
					this.#commandBytes = 0;
					this.#releaseLiterals();
					this.#send(`${tag} NO [TOOBIG] Literal is too large`);

					if (literal[2] === "+") {
						this.#send("* BYE Literal is too large");
						this.#close();
					}

					continue;
				}

				if (this.#options.memory && size > 0 && !this.#options.memory.take(size)) {
					const tag = /^(\S+)/u.exec(typeof this.#segments[0] === "string" ? this.#segments[0] : "")?.[1] ?? "*";
					this.#segments = [];
					this.#commandBytes = 0;
					this.#releaseLiterals();
					this.#send(`${tag} NO [UNAVAILABLE] The server is busy, try again later`);

					if (literal[2] === "+") {
						this.#send("* BYE The server is busy, try again later");
						this.#close();
					}

					continue;
				}

				this.#literalHeld += this.#options.memory ? size : 0;
				this.#commandBytes += size;

				if (size === 0) {
					this.#segments.push(Buffer.alloc(0));
				} else {
					this.#literalRemaining = size;
				}

				if (literal[2] !== "+") {
					this.#send("+ Ready for literal data");
				}

				continue;
			}

			this.#segments.push(line);
			const segments = this.#segments;
			this.#segments = [];
			this.#commandBytes = 0;

			try {
				await this.#command(segments);
			} finally {
				this.#releaseLiterals();
			}
		}
	}

	async #command(segments: Array<string | Buffer>): Promise<void> {
		const first = typeof segments[0] === "string" ? segments[0] : "";
		let tag = /^([^\s(){%*"\\+]+)(?: |$)/u.exec(first)?.[1] ?? "*";

		try {
			const tokens = tokenize(segments);
			const tagToken = tokens[0];
			const nameToken = tokens[1];

			if (tagToken?.type !== "atom" || !/^[^\s(){%*"\\+]+$/u.test(tagToken.value)) {
				this.#send("* BAD Command tag is invalid");
				return;
			}

			tag = tagToken.value;

			if (nameToken?.type !== "atom") {
				throw new ImapSyntaxError();
			}

			let name = nameToken.value.toUpperCase();
			let args = tokens.slice(2);
			let byUid = false;

			if (name === "UID") {
				byUid = true;
				name = tokenText(args[0]).toUpperCase();
				args = args.slice(1);

				if (!["FETCH", "STORE", "SEARCH", "COPY", "MOVE", "EXPUNGE"].includes(name)) {
					throw new ImapSyntaxError();
				}
			}

			await this.#dispatch(tag, name, args, byUid);
		} catch (error) {
			if (error instanceof ImapSyntaxError) {
				this.#send(`${tag} BAD ${error.message}`);
			} else if (error instanceof NoError || error instanceof ImapMailboxError) {
				this.#send(`${tag} NO ${error.message}`);
			} else if (error instanceof StorageQuotaExceededError) {
				this.#send(`${tag} NO [OVERQUOTA] Mailbox storage limit reached`);
			} else {
				console.error("IMAP command failed", error);
				this.#send(`${tag} NO Server error`);
			}
		}
	}

	async #dispatch(tag: string, name: string, args: ImapToken[], byUid: boolean): Promise<void> {
		if (name !== "LOGOUT" && !(await this.#stillAllowed())) {
			return;
		}

		if (name === "CAPABILITY") {
			this.#send(`* CAPABILITY ${CAPABILITIES}${this.#identity ? "" : " AUTH=PLAIN"}`);
			this.#send(`${tag} OK CAPABILITY completed`);
			return;
		}

		if (name === "NOOP" || name === "CHECK") {
			await this.#refresh();
			this.#send(`${tag} OK ${name} completed`);
			return;
		}

		if (name === "LOGOUT") {
			this.#send("* BYE RabbitMail IMAP signing off");
			this.#send(`${tag} OK LOGOUT completed`);
			this.#close();
			return;
		}

		if (name === "ID") {
			this.#send('* ID ("name" "RabbitMail")');
			this.#send(`${tag} OK ID completed`);
			return;
		}

		if (name === "STARTTLS") {
			this.#send(`${tag} BAD The connection is already encrypted`);
			return;
		}

		if (name === "LOGIN") {
			this.#requireAnonymous();
			await this.#signIn(tag, tokenText(args[0]), tokenText(args[1]), "LOGIN");
			return;
		}

		if (name === "AUTHENTICATE") {
			this.#requireAnonymous();

			if (tokenText(args[0]).toUpperCase() !== "PLAIN") {
				throw new NoError("Authentication mechanism is not supported");
			}

			const finish = async (encoded: string) => {
				const parts = encoded === "=" ? [""] : Buffer.from(encoded, "base64").toString("utf8").split("\0");

				if (encoded === "*" || parts.length !== 3) {
					this.#send(`${tag} BAD Authentication was cancelled or malformed`);
					return;
				}

				await this.#signIn(tag, parts[1] ?? "", parts[2] ?? "", "AUTHENTICATE");
			};

			if (args[1]) {
				await finish(tokenText(args[1]));
			} else {
				this.#continuation = finish;
				this.#send("+ ");
			}

			return;
		}

		const identity = this.#identity;

		if (!identity || !this.#vault || !this.#registration) {
			throw new NoError("Sign in first");
		}

		if (name === "NAMESPACE") {
			this.#send('* NAMESPACE (("" "/")) NIL NIL');
			this.#send(`${tag} OK NAMESPACE completed`);
			return;
		}

		if (name === "ENABLE") {
			this.#send("* ENABLED");
			this.#send(`${tag} OK ENABLE completed`);
			return;
		}

		if (name === "LIST" || name === "LSUB") {
			await this.#list(tag, name, args);
			return;
		}

		if (name === "SUBSCRIBE" || name === "UNSUBSCRIBE") {
			this.#send(`${tag} OK ${name} completed`);
			return;
		}

		if (name === "CREATE") {
			await this.#store.createMailbox(identity.accountId, tokenText(args[0]));
			this.#send(`${tag} OK CREATE completed`);
			return;
		}

		if (name === "DELETE") {
			const target = normalizeMailboxName(tokenText(args[0]));

			if (this.#selected?.mailbox.name === target) {
				throw new NoError("Close the mailbox before deleting it");
			}

			await this.#store.deleteMailbox(identity.accountId, target);
			this.#send(`${tag} OK DELETE completed`);
			return;
		}

		if (name === "RENAME") {
			await this.#store.renameMailbox(identity.accountId, tokenText(args[0]), tokenText(args[1]));
			this.#send(`${tag} OK RENAME completed`);
			return;
		}

		if (name === "STATUS") {
			await this.#status(tag, args);
			return;
		}

		if (name === "SELECT" || name === "EXAMINE") {
			await this.#select(tag, tokenText(args[0]), name === "EXAMINE");
			return;
		}

		if (name === "APPEND") {
			await this.#append(tag, args);
			return;
		}

		if (name === "IDLE") {
			this.#send("+ idling");
			this.#idleTimer = setInterval(() => {
				void this.#stillAllowed()
					.then((allowed) => (allowed ? this.#refresh() : undefined))
					.catch(() => undefined);
			}, this.#options.idlePollMs ?? 15_000);
			this.#continuation = async () => {
				this.#stopIdle();
				await this.#refreshQueue;
				this.#send(`${tag} OK IDLE completed`);
			};
			return;
		}

		const selected = this.#selected;

		if (!selected) {
			throw new NoError("Select a mailbox first");
		}

		if (name === "CLOSE" || name === "UNSELECT") {
			if (name === "CLOSE" && !selected.readOnly) {
				await this.#store.expunge(
					identity.accountId,
					selected.mailbox.name,
					selected.messages.filter((message) => message.flags.includes("\\Deleted")).map((message) => message.uid),
				);
			}

			this.#selected = null;
			this.#send(`${tag} OK ${name} completed`);
			return;
		}

		if (name === "EXPUNGE") {
			this.#requireWritable(selected);
			const only = byUid ? parseSequenceSet(tokenText(args[0]), selected.messages.at(-1)?.uid ?? 0) : null;
			const doomed = selected.messages.filter((message) => message.flags.includes("\\Deleted") && (!only || inSequenceSet(only, message.uid)));
			await this.#store.expunge(
				identity.accountId,
				selected.mailbox.name,
				doomed.map((message) => message.uid),
			);
			this.#removeFromView(selected, new Set(doomed.map((message) => message.uid)));
			this.#send(`${tag} OK EXPUNGE completed`);
			return;
		}

		if (name === "SEARCH") {
			await this.#search(tag, selected, args, byUid);
			return;
		}

		if (name === "FETCH") {
			await this.#fetch(tag, selected, args, byUid);
			return;
		}

		if (name === "STORE") {
			await this.#storeFlags(tag, selected, args, byUid);
			return;
		}

		if (name === "COPY" || name === "MOVE") {
			await this.#copy(tag, selected, args, byUid, name === "MOVE");
			return;
		}

		throw new ImapSyntaxError("Command is not recognized");
	}

	#requireAnonymous(): void {
		if (this.#identity) {
			throw new ImapSyntaxError("Already signed in");
		}
	}

	#requireWritable(selected: Selected): void {
		if (selected.readOnly) {
			throw new NoError("Mailbox is read-only");
		}
	}

	#stopIdle(): void {
		if (this.#idleTimer) {
			clearInterval(this.#idleTimer);
			this.#idleTimer = null;
		}
	}

	async #signIn(tag: string, username: string, password: string, command: string): Promise<void> {
		const identity = await this.#access.authenticate(username, password, this.#options.remoteAddress);
		const opened = identity ? await this.#access.open(identity.accountId) : null;

		mailLog("imap.login", {
			remote: this.#options.remoteAddress ?? "",
			user: username.slice(0, 320),
			result: identity && opened ? "ok" : "failed",
		});

		if (!identity || !opened) {
			this.#authFailures += 1;

			if (this.#authFailures >= MAX_AUTH_FAILURES) {
				this.#send("* BYE Too many authentication failures");
				this.#close();
				return;
			}

			this.#send(`${tag} NO [AUTHENTICATIONFAILED] Sign-in failed. Use an app password of a standard mailbox`);
			return;
		}

		this.#identity = identity;
		this.#accessCheckedAt = Date.now();
		this.#vault = opened.vault;
		this.#registration = opened.registration;
		await this.#store.sync(identity.accountId, opened.vault);
		this.#send(`${tag} OK [CAPABILITY ${CAPABILITIES}] ${command} completed`);
	}

	async #list(tag: string, name: string, args: ImapToken[]): Promise<void> {
		const selection = args[0]?.type === "list" ? args.shift() : undefined;
		const specialOnly = selection?.type === "list" && selection.items.some((item) => tokenText(item).toUpperCase() === "SPECIAL-USE");
		const reference = tokenText(args[0]);
		const pattern = tokenText(args[1]);

		if (pattern === "") {
			this.#send(`* ${name} (\\Noselect) "/" ""`);
			this.#send(`${tag} OK ${name} completed`);
			return;
		}

		const matcher = listPattern(`${reference}${pattern}`);
		const mailboxes = await this.#store.mailboxes(this.#identity!.accountId);

		for (const mailbox of mailboxes) {
			if (!matcher.test(mailbox.name) || (specialOnly && !mailbox.specialUse)) {
				continue;
			}

			const hasChildren = mailboxes.some((other) => other.name.startsWith(`${mailbox.name}/`));
			const attributes = [hasChildren ? "\\HasChildren" : "\\HasNoChildren", ...(mailbox.specialUse ? [mailbox.specialUse] : [])];
			this.#send(`* ${name} (${attributes.join(" ")}) "/" ${imapString(mailbox.name)}`);
		}

		this.#send(`${tag} OK ${name} completed`);
	}

	async #status(tag: string, args: ImapToken[]): Promise<void> {
		const accountId = this.#identity!.accountId;
		await this.#store.sync(accountId, this.#vault!);
		const status = await this.#store.status(accountId, tokenText(args[0]));

		if (!status || args[1]?.type !== "list") {
			throw new NoError("Mailbox does not exist");
		}

		const values = args[1].items.map((item) => {
			const key = tokenText(item).toUpperCase();
			const value =
				key === "MESSAGES"
					? status.messages
					: key === "RECENT"
						? 0
						: key === "UIDNEXT"
							? status.uidNext
							: key === "UIDVALIDITY"
								? status.uidValidity
								: key === "UNSEEN"
									? status.unseen
									: null;

			if (value === null) {
				throw new ImapSyntaxError("Status item is not supported");
			}

			return `${key} ${value}`;
		});
		this.#send(`* STATUS ${imapString(status.name)} (${values.join(" ")})`);
		this.#send(`${tag} OK STATUS completed`);
	}

	async #select(tag: string, name: string, readOnly: boolean): Promise<void> {
		const accountId = this.#identity!.accountId;
		this.#selected = null;
		await this.#store.sync(accountId, this.#vault!);
		const mailbox = await this.#store.mailbox(accountId, name);

		if (!mailbox) {
			throw new NoError("Mailbox does not exist");
		}

		const messages = await this.#store.messages(accountId, mailbox.name);
		this.#selected = { mailbox, readOnly, messages };
		const firstUnseen = messages.findIndex((message) => !message.flags.includes("\\Seen"));
		this.#send(`* FLAGS (${SYSTEM_FLAGS.join(" ")})`);
		this.#send(`* OK [PERMANENTFLAGS (${readOnly ? "" : `${SYSTEM_FLAGS.join(" ")} \\*`})] Flags permitted`);
		this.#send(`* ${messages.length} EXISTS`);
		this.#send("* 0 RECENT");

		if (firstUnseen >= 0) {
			this.#send(`* OK [UNSEEN ${firstUnseen + 1}] First unseen message`);
		}

		this.#send(`* OK [UIDVALIDITY ${mailbox.uidValidity}] UIDs valid`);
		this.#send(`* OK [UIDNEXT ${mailbox.uidNext}] Predicted next UID`);
		this.#send(`${tag} OK [${readOnly ? "READ-ONLY" : "READ-WRITE"}] ${readOnly ? "EXAMINE" : "SELECT"} completed`);
	}

	async #append(tag: string, args: ImapToken[]): Promise<void> {
		const mailboxName = tokenText(args[0]);
		const literal = args.at(-1);
		const middle = args.slice(1, -1);

		if (literal?.type !== "literal" || middle.length > 2) {
			throw new ImapSyntaxError();
		}

		const flagsToken = middle.find((token) => token.type === "list");
		const dateToken = middle.find((token) => token.type !== "list");
		const date = dateToken ? parseImapDate(tokenText(dateToken)) : new Date();

		if (!date) {
			throw new ImapSyntaxError("Date is invalid");
		}

		if (literal.value.length === 0) {
			throw new NoError("Message is empty");
		}

		const accountId = this.#identity!.accountId;

		if (!(await this.#store.mailbox(accountId, mailboxName))) {
			this.#send(`${tag} NO [TRYCREATE] Mailbox does not exist`);
			return;
		}

		const stored = await this.#store.append(accountId, this.#registration!, mailboxName, literal.value, parseFlags(flagsToken), date);

		if (this.#selected?.mailbox.name === normalizeMailboxName(mailboxName)) {
			await this.#refresh();
		}

		this.#send(`${tag} OK [APPENDUID ${stored.uidValidity} ${stored.uid}] APPEND completed`);
	}

	#refresh(): Promise<void> {
		const run = this.#refreshQueue.then(() => this.#refreshNow());
		this.#refreshQueue = run.catch(() => undefined);
		return run;
	}

	async #refreshNow(): Promise<void> {
		const selected = this.#selected;
		const identity = this.#identity;

		if (!selected || !identity || !this.#vault) {
			return;
		}

		await this.#store.sync(identity.accountId, this.#vault);
		const current = await this.#store.messages(identity.accountId, selected.mailbox.name);

		if (this.#selected !== selected) {
			return;
		}

		const byUid = new Map(current.map((message) => [message.uid, message]));
		this.#removeFromView(selected, new Set(selected.messages.filter((message) => !byUid.has(message.uid)).map((message) => message.uid)));

		selected.messages.forEach((message, index) => {
			const latest = byUid.get(message.uid)!;

			if (latest.flags.join(" ") !== message.flags.join(" ")) {
				message.flags = latest.flags;
				this.#send(`* ${index + 1} FETCH (FLAGS (${message.flags.join(" ")}))`);
			}
		});

		const known = new Set(selected.messages.map((message) => message.uid));
		const arrived = current.filter((message) => !known.has(message.uid));

		if (arrived.length > 0) {
			selected.messages.push(...arrived);
			this.#send(`* ${selected.messages.length} EXISTS`);
		}
	}

	#removeFromView(selected: Selected, uids: Set<number>): void {
		for (let index = selected.messages.length - 1; index >= 0; index -= 1) {
			if (uids.has(selected.messages[index]!.uid)) {
				selected.messages.splice(index, 1);
				this.#send(`* ${index + 1} EXPUNGE`);
			}
		}
	}

	#resolve(selected: Selected, value: string, byUid: boolean): Array<[ImapMessage, number]> {
		const largest = byUid ? (selected.messages.at(-1)?.uid ?? 0) : selected.messages.length;
		const set = parseSequenceSet(value, largest);
		const matched: Array<[ImapMessage, number]> = [];

		selected.messages.forEach((message, index) => {
			if (inSequenceSet(set, byUid ? message.uid : index + 1)) {
				matched.push([message, index + 1]);
			}
		});

		return matched;
	}

	async #load(message: ImapMessage): Promise<LoadedMessage | null> {
		const raw = await this.#store.load(this.#identity!.accountId, this.#vault!, message.recordId);
		return raw ? { raw, mime: parseMime(raw) } : null;
	}

	async #fetch(tag: string, selected: Selected, args: ImapToken[], byUid: boolean): Promise<void> {
		const itemsToken = args[1];
		let items = (itemsToken?.type === "list" ? itemsToken.items : itemsToken ? [itemsToken] : []).map((item) => tokenText(item));

		if (items.length === 1) {
			const macro = items[0]!.toUpperCase();
			items =
				macro === "ALL"
					? ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE"]
					: macro === "FAST"
						? ["FLAGS", "INTERNALDATE", "RFC822.SIZE"]
						: macro === "FULL"
							? ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY"]
							: items;
		}

		if (items.length === 0) {
			throw new ImapSyntaxError();
		}

		if (byUid && !items.some((item) => item.toUpperCase() === "UID")) {
			items.unshift("UID");
		}

		for (const [message, sequence] of this.#resolve(selected, tokenText(args[0]), byUid)) {
			const parts: Array<string | Buffer> = [];
			let loaded: LoadedMessage | null | undefined;
			let missing = false;
			let markSeen = false;
			const content = async () => {
				loaded ??= await this.#load(message);

				if (!loaded) {
					missing = true;
				}

				return loaded;
			};
			const literal = (label: string, data: Buffer) => {
				parts.push(`${label} {${data.length}}\r\n`, data);
			};

			for (const item of items) {
				const upper = item.toUpperCase();

				if (parts.length > 0) {
					parts.push(" ");
				}

				if (upper === "UID") {
					parts.push(`UID ${message.uid}`);
				} else if (upper === "FLAGS") {
					parts.push("\0flags");
				} else if (upper === "INTERNALDATE") {
					parts.push(`INTERNALDATE "${formatImapDate(message.internalDate)}"`);
				} else if (upper === "RFC822.SIZE") {
					parts.push(`RFC822.SIZE ${message.size}`);
				} else if (upper === "ENVELOPE") {
					const data = await content();
					parts.push(`ENVELOPE ${data ? envelope(data.mime) : "NIL"}`);
				} else if (upper === "BODYSTRUCTURE" || upper === "BODY") {
					const data = await content();
					parts.push(`${upper} ${data ? bodyStructure(data.mime, upper === "BODYSTRUCTURE") : "NIL"}`);
				} else if (upper === "RFC822" || upper === "RFC822.HEADER" || upper === "RFC822.TEXT") {
					const data = await content();
					const specifier = upper === "RFC822" ? "" : upper === "RFC822.HEADER" ? "HEADER" : "TEXT";
					markSeen ||= upper !== "RFC822.HEADER";
					literal(upper, data ? (extractSection(data.raw, data.mime, { path: [], specifier, fields: [] }) ?? Buffer.alloc(0)) : Buffer.alloc(0));
				} else {
					const match = /^BODY(\.PEEK)?\[(.*)\](?:<(\d+)(?:\.(\d+))?>)?$/isu.exec(item);

					if (!match) {
						throw new ImapSyntaxError("Fetch item is not supported");
					}

					const request = sectionRequest(match[2]!);
					const data = await content();
					const section = data ? extractSection(data.raw, data.mime, request) : null;
					const label = `BODY[${
						match[2]!.toUpperCase().startsWith("HEADER.FIELDS") || /\(/u.test(match[2]!)
							? match[2]!.replace(/^[^(]*/u, (prefix) => prefix.toUpperCase())
							: match[2]!.toUpperCase()
					}]`;
					markSeen ||= !match[1];

					if (!section) {
						parts.push(`${label} NIL`);
					} else if (match[3] !== undefined) {
						const start = Number(match[3]);
						const length = match[4] === undefined ? section.length : Number(match[4]);
						literal(`${label}<${start}>`, section.subarray(start, start + length));
					} else {
						literal(label, section);
					}
				}
			}

			if (missing) {
				continue;
			}

			if (markSeen && !selected.readOnly && !message.flags.includes("\\Seen")) {
				message.flags = [...message.flags, "\\Seen"];
				await this.#store.setFlags(this.#identity!.accountId, selected.mailbox.name, message.uid, message.flags);

				if (!parts.includes("\0flags")) {
					parts.push(" ", "\0flags");
				}
			}

			const flags = `FLAGS (${message.flags.join(" ")})`;
			this.#send(`* ${sequence} FETCH (`, ...parts.map((part) => (part === "\0flags" ? flags : part)), ")");
		}

		this.#send(`${tag} OK FETCH completed`);
	}

	async #storeFlags(tag: string, selected: Selected, args: ImapToken[], byUid: boolean): Promise<void> {
		this.#requireWritable(selected);
		const match = /^([+-]?)FLAGS(\.SILENT)?$/iu.exec(tokenText(args[1]));

		if (!match) {
			throw new ImapSyntaxError("Store item is not supported");
		}

		const flags = parseFlags(args.length > 3 ? { type: "list", items: args.slice(2) } : args[2]);

		for (const [message, sequence] of this.#resolve(selected, tokenText(args[0]), byUid)) {
			const next =
				match[1] === "+" ? [...new Set([...message.flags, ...flags])] : match[1] === "-" ? message.flags.filter((flag) => !flags.includes(flag)) : flags;

			if (next.length > MAX_FLAGS) {
				throw new NoError("Too many flags");
			}

			message.flags = next;
			await this.#store.setFlags(this.#identity!.accountId, selected.mailbox.name, message.uid, next);

			if (!match[2]) {
				this.#send(`* ${sequence} FETCH (${byUid ? `UID ${message.uid} ` : ""}FLAGS (${next.join(" ")}))`);
			}
		}

		this.#send(`${tag} OK STORE completed`);
	}

	async #copy(tag: string, selected: Selected, args: ImapToken[], byUid: boolean, move: boolean): Promise<void> {
		if (move) {
			this.#requireWritable(selected);
		}

		const accountId = this.#identity!.accountId;
		const target = tokenText(args[1]);

		if (!(await this.#store.mailbox(accountId, target))) {
			this.#send(`${tag} NO [TRYCREATE] Mailbox does not exist`);
			return;
		}

		if (move && normalizeMailboxName(target) === selected.mailbox.name) {
			throw new NoError("Messages are already in this mailbox");
		}

		const uids = this.#resolve(selected, tokenText(args[0]), byUid).map(([message]) => message.uid);
		const result = move
			? await this.#store.move(accountId, selected.mailbox.name, uids, target)
			: await this.#store.copy(accountId, selected.mailbox.name, uids, target);
		const code =
			result.pairs.length > 0
				? `[COPYUID ${result.uidValidity} ${formatSequenceSet(result.pairs.map(([source]) => source))} ` +
					`${formatSequenceSet(result.pairs.map(([, copied]) => copied))}] `
				: "";

		if (move) {
			if (code) {
				this.#send(`* OK ${code}Moved`);
			}

			this.#removeFromView(selected, new Set(result.pairs.map(([source]) => source)));
			this.#send(`${tag} OK MOVE completed`);
			return;
		}

		this.#send(`${tag} OK ${code}COPY completed`);
	}

	async #search(tag: string, selected: Selected, args: ImapToken[], byUid: boolean): Promise<void> {
		let keys = args;

		if (keys[0]?.type === "atom" && keys[0].value.toUpperCase() === "CHARSET") {
			const charset = tokenText(keys[1]).toUpperCase();

			if (charset !== "UTF-8" && charset !== "US-ASCII") {
				this.#send(`${tag} NO [BADCHARSET (UTF-8)] Character set is not supported`);
				return;
			}

			keys = keys.slice(2);
		}

		const cache = new Map<number, LoadedMessage | null>();
		const content = async (message: ImapMessage) => {
			if (!cache.has(message.uid)) {
				cache.set(message.uid, await this.#load(message));
			}

			return cache.get(message.uid) ?? null;
		};
		const usage = { content: false, date: false };
		const matcher = this.#searchKeys(selected, keys, content, usage);
		const found: number[] = [];
		const windowDays = this.#options.searchWindowDays ?? 365;
		const oldest = usage.content && !usage.date && windowDays > 0 ? new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString() : "";

		for (const [index, message] of selected.messages.entries()) {
			if (message.internalDate >= oldest && (await matcher(message, index + 1))) {
				found.push(byUid ? message.uid : index + 1);
			}

			cache.delete(message.uid);
		}

		this.#send(`* SEARCH${found.length > 0 ? ` ${found.join(" ")}` : ""}`);
		this.#send(`${tag} OK SEARCH completed`);
	}

	#searchKeys(
		selected: Selected,
		tokens: ImapToken[],
		content: (message: ImapMessage) => Promise<LoadedMessage | null>,
		usage: { content: boolean; date: boolean },
	): Matcher {
		const queue = [...tokens];
		const costly = new Set<Matcher>();
		const expensive = (matcher: Matcher): Matcher => {
			usage.content = true;
			costly.add(matcher);
			return matcher;
		};
		const flag =
			(name: string, present: boolean): Matcher =>
			(message) =>
				message.flags.includes(name) === present;
		const header = (name: string, needle: string): Matcher =>
			expensive(async (message) => {
				const data = await content(message);
				const wanted = needle.toLowerCase();
				return data?.mime.headers.some((entry) => entry.name === name && entry.value.toLowerCase().includes(wanted)) ?? false;
			});
		const body = (needle: string, includeHeaders: boolean): Matcher =>
			expensive(async (message) => {
				const data = await content(message);

				if (!data) {
					return false;
				}

				const text = data.raw
					.subarray(includeHeaders ? 0 : data.mime.bodyStart)
					.toString("utf8")
					.toLowerCase();
				return text.includes(needle.toLowerCase());
			});
		const day = (value: string): number => {
			usage.date = true;
			const date = parseImapDate(value);

			if (!date) {
				throw new ImapSyntaxError("Date is invalid");
			}

			return date.valueOf();
		};
		const number = (value: string): number => {
			if (!/^\d+$/u.test(value)) {
				throw new ImapSyntaxError("Number is invalid");
			}

			return Number(value);
		};
		const next = (): Matcher => {
			const token = queue.shift();

			if (!token) {
				throw new ImapSyntaxError("Search key is missing");
			}

			if (token.type === "list") {
				return this.#searchKeys(selected, token.items, content, usage);
			}

			const key = tokenText(token).toUpperCase();
			const argument = () => tokenText(queue.shift());
			const received = (message: ImapMessage) => new Date(message.internalDate).valueOf();
			const DAY = 24 * 60 * 60 * 1000;

			switch (key) {
				case "ALL":
					return () => true;
				case "ANSWERED":
					return flag("\\Answered", true);
				case "UNANSWERED":
					return flag("\\Answered", false);
				case "DELETED":
					return flag("\\Deleted", true);
				case "UNDELETED":
					return flag("\\Deleted", false);
				case "DRAFT":
					return flag("\\Draft", true);
				case "UNDRAFT":
					return flag("\\Draft", false);
				case "FLAGGED":
					return flag("\\Flagged", true);
				case "UNFLAGGED":
					return flag("\\Flagged", false);
				case "SEEN":
					return flag("\\Seen", true);
				case "UNSEEN":
					return flag("\\Seen", false);
				case "NEW":
				case "RECENT":
					return () => false;
				case "OLD":
					return () => true;
				case "KEYWORD":
					return flag(argument(), true);
				case "UNKEYWORD":
					return flag(argument(), false);
				case "LARGER": {
					const size = number(argument());
					return (message) => message.size > size;
				}
				case "SMALLER": {
					const size = number(argument());
					return (message) => message.size < size;
				}
				case "BEFORE":
				case "SENTBEFORE": {
					const date = day(argument());
					return (message) => received(message) < date;
				}
				case "SINCE":
				case "SENTSINCE": {
					const date = day(argument());
					return (message) => received(message) >= date;
				}
				case "ON":
				case "SENTON": {
					const date = day(argument());
					return (message) => received(message) >= date && received(message) < date + DAY;
				}
				case "UID": {
					const set = parseSequenceSet(argument(), selected.messages.at(-1)?.uid ?? 0);
					return (message) => inSequenceSet(set, message.uid);
				}
				case "NOT": {
					const inner = next();
					return async (message, sequence) => !(await inner(message, sequence));
				}
				case "OR": {
					const left = next();
					const right = next();
					return async (message, sequence) => (await left(message, sequence)) || (await right(message, sequence));
				}
				case "FROM":
				case "TO":
				case "CC":
				case "BCC":
				case "SUBJECT":
					return header(key.toLowerCase(), argument());
				case "HEADER": {
					const name = argument().toLowerCase();
					return header(name, argument());
				}
				case "BODY":
					return body(argument(), false);
				case "TEXT":
					return body(argument(), true);
				default: {
					if (/^[\d*:,]+$/u.test(key)) {
						const set = parseSequenceSet(key, selected.messages.length);
						return (_message, sequence) => inSequenceSet(set, sequence);
					}

					throw new ImapSyntaxError("Search key is not supported");
				}
			}
		};
		const matchers: Matcher[] = [];

		while (queue.length > 0) {
			matchers.push(next());
		}

		matchers.sort((left, right) => Number(costly.has(left)) - Number(costly.has(right)));

		return async (message, sequence) => {
			for (const matcher of matchers) {
				if (!(await matcher(message, sequence))) {
					return false;
				}
			}

			return true;
		};
	}
}
