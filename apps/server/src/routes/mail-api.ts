import type { Context, Web } from "@rabbit-company/web";
import { decodeMailSummary, isLabelKeyword, labelKeywords, type MailSummary } from "@rabbitmail/protocol";
import { decryptVaultObject, type UnlockedVault } from "@rabbitmail/vault";
import PostalMime, { type Address, type Email } from "postal-mime";
import type { Account } from "../database/account-repository.ts";
import type { ApiKeyRepository, ApiKeyScope } from "../database/api-key-repository.ts";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import { parseDateRange, type DateRange, type VaultObjectRepository } from "../database/vault-object-repository.ts";
import { ImapMailboxError, type ImapMailboxEntry, type ImapMailboxStore } from "../imap/mailbox-store.ts";
import type { MailSearch } from "../services/mail-search.ts";
import { apiKeyOrResponse } from "./api-access.ts";
import { jsonRequest, requestBody, type AuthServices } from "./auth.ts";

export interface MailApiServices extends AuthServices {
	apiKeys: ApiKeyRepository;
	vaultKeys: VaultKeyRepository;
	vaultObjects: VaultObjectRepository;
	mailboxStore: ImapMailboxStore;
	mailSearch?: MailSearch;
}

export const MAIL_API_PAGE_LIMIT = 100;
const DEFAULT_PAGE = 50;
const RECORD_ID = /^[a-zA-Z0-9_-]{43}$/u;
const CURSOR = /^([0-9T:.Z+-]{10,32})\|([a-zA-Z0-9_-]{43})$/u;
const NO_STORE = { "Cache-Control": "no-store" };
const DOWNLOAD_HEADERS = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Content-Security-Policy": "sandbox; default-src 'none'",
};
const PARSE_OPTIONS = { attachmentEncoding: "arraybuffer", maxNestingDepth: 50, maxPartCount: 500, maxRfc822NestingDepth: 3 } as const;
const ZERO_ACCESS = "This is a zero-access mailbox. Its mail is encrypted with a key only its owner holds, so the API cannot read or change it";

interface Unlocked {
	account: Account;
	vault: UnlockedVault;
}

interface PlainAddress {
	name: string;
	address: string;
}

function clean(value: string, limit: number): string {
	return value.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]+/gu, " ").slice(0, limit);
}

function addresses(list: Address[] | Address | undefined): PlainAddress[] {
	const flat = (Array.isArray(list) ? list : list ? [list] : []).flatMap((entry) => (entry.group ? entry.group : [entry]));
	return flat
		.filter((entry) => entry.address)
		.slice(0, 200)
		.map((entry) => ({ name: clean(entry.name ?? "", 200), address: clean(entry.address ?? "", 320).toLowerCase() }));
}

function messageIdValue(value: string | undefined): string | null {
	return value?.match(/<[^<>\s]{1,990}>/u)?.[0] ?? null;
}

function attachmentSize(content: string | ArrayBuffer | Uint8Array): number {
	return typeof content === "string" ? content.length : content.byteLength;
}

function folderName(name: string): string {
	return name.toUpperCase() === "INBOX" ? "INBOX" : name;
}

function entryState(entries: ImapMailboxEntry[]) {
	const primary = entries.find((entry) => entry.mailbox !== "Trash") ?? entries[0]!;
	const flags = [...new Set(entries.flatMap((entry) => entry.flags))];
	return {
		folder: folderName(primary.mailbox),
		folders: [...new Set(entries.map((entry) => folderName(entry.mailbox)))],
		flags,
		read: flags.includes("\\Seen"),
		starred: flags.includes("\\Flagged"),
		answered: flags.includes("\\Answered"),
		labels: labelKeywords(flags),
		receivedAt: primary.internalDate,
		size: primary.size,
	};
}

function summaryView(summary: MailSummary | null) {
	return {
		from: summary?.from ?? null,
		to: summary?.to ?? [],
		cc: summary?.cc ?? [],
		replyTo: summary?.replyTo ?? null,
		subject: summary?.subject ?? "",
		date: summary?.date ?? null,
		preview: summary?.preview ?? "",
		messageId: summary?.messageId ?? null,
		inReplyTo: summary?.inReplyTo ?? null,
		attachments: (summary?.attachments ?? []).map((attachment) => ({ filename: attachment.name, size: attachment.size })),
	};
}

function fallbackSummary(email: Email): MailSummary {
	const format = (list: PlainAddress[]) => list.map((entry) => (entry.name ? `${entry.name} <${entry.address}>` : entry.address));
	return {
		version: 1,
		from: addresses(email.from)[0] ?? null,
		to: format(addresses(email.to)),
		cc: format(addresses(email.cc)),
		bcc: [],
		replyTo: format(addresses(email.replyTo))[0] ?? null,
		subject: clean(email.subject ?? "", 1000),
		date: email.date ? new Date(email.date).toISOString() : null,
		preview: clean((email.text ?? "").replace(/\s+/gu, " ").trim(), 200),
		messageId: messageIdValue(email.messageId),
		inReplyTo: messageIdValue(email.inReplyTo),
		references: [],
		attachments: email.attachments.map((attachment) => ({ name: clean(attachment.filename ?? "", 255), size: attachmentSize(attachment.content) })),
		encrypted: false,
		source: "local",
		mailbox: "",
		flags: [],
		internalDate: null,
		rawSize: 0,
	};
}

function range(context: Context): DateRange | Response {
	try {
		return parseDateRange(context.query().get("since"), context.query().get("until"));
	} catch (error) {
		if (error instanceof RangeError) {
			return context.json({ error: error.message }, 400, NO_STORE);
		}

		throw error;
	}
}

function partialRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}

	const record = value as Record<string, unknown>;
	return Object.keys(record).every((key) => keys.includes(key)) ? record : null;
}

function labelList(value: unknown): string[] | null {
	if (value === undefined) {
		return [];
	}

	return Array.isArray(value) && value.length <= 50 && value.every((item) => typeof item === "string" && isLabelKeyword(item)) ? (value as string[]) : null;
}

const MAX_BATCH = 500;
const CHANGE_KEYS = ["read", "starred", "folder", "addLabels", "removeLabels"] as const;
const CHANGE_ERROR = "Send read, starred, folder, addLabels or removeLabels";

interface MessageChanges {
	folder?: string;
	add: string[];
	remove: string[];
}

function messageChanges(body: Record<string, unknown> | null): MessageChanges | null {
	const addLabels = labelList(body?.addLabels);
	const removeLabels = labelList(body?.removeLabels);

	if (
		!body ||
		Object.keys(body).length === 0 ||
		(body.read !== undefined && typeof body.read !== "boolean") ||
		(body.starred !== undefined && typeof body.starred !== "boolean") ||
		(body.folder !== undefined && (typeof body.folder !== "string" || body.folder.length < 1 || body.folder.length > 200)) ||
		!addLabels ||
		!removeLabels
	) {
		return null;
	}

	return {
		...(typeof body.folder === "string" && { folder: body.folder }),
		add: [...addLabels, ...(body.read === true ? ["\\Seen"] : []), ...(body.starred === true ? ["\\Flagged"] : [])],
		remove: [...removeLabels, ...(body.read === false ? ["\\Seen"] : []), ...(body.starred === false ? ["\\Flagged"] : [])],
	};
}

export function registerMailApiRoutes(app: Web, services: MailApiServices): void {
	const unlock = async (context: Context, scope: ApiKeyScope): Promise<Unlocked | Response> => {
		const access = await apiKeyOrResponse(services, context, scope);

		if (access instanceof Response) {
			return access;
		}

		const vault = (await services.vaultKeys.mode(access.account.id)) === "standard" ? await services.vaultKeys.unlock(access.account.id) : null;

		if (!vault) {
			return context.json({ error: ZERO_ACCESS }, 403, NO_STORE);
		}

		await services.mailboxStore.sync(access.account.id, vault);
		return { account: access.account, vault };
	};

	const summaries = async (accountId: string, vault: UnlockedVault, ids: string[]): Promise<Map<string, MailSummary | null>> => {
		const encrypted = await services.vaultObjects.summaries(accountId, ids);
		const result = new Map<string, MailSummary | null>();

		for (const id of ids) {
			const sealed = encrypted.get(id);
			let summary: MailSummary | null = null;

			if (sealed) {
				try {
					const plain = await decryptVaultObject(vault, sealed);

					try {
						summary = decodeMailSummary(plain);
					} finally {
						plain.fill(0);
					}
				} catch {
					summary = null;
				}
			}

			if (!summary) {
				const raw = await services.mailboxStore.load(accountId, vault, id).catch(() => null);

				if (raw) {
					try {
						summary = fallbackSummary(await PostalMime.parse(raw, PARSE_OPTIONS));
					} catch {
						summary = null;
					} finally {
						raw.fill(0);
					}
				}
			}

			result.set(id, summary);
		}

		return result;
	};

	const listView = async (accountId: string, vault: UnlockedVault, entries: ImapMailboxEntry[]) => {
		const grouped = new Map<string, ImapMailboxEntry[]>();

		for (const entry of entries) {
			grouped.set(entry.recordId, [...(grouped.get(entry.recordId) ?? []), entry]);
		}

		const found = await summaries(accountId, vault, [...grouped.keys()]);
		return [...grouped].map(([id, group]) => ({ id, ...entryState(group), ...summaryView(found.get(id) ?? null) }));
	};

	const message = async (context: Context, unlocked: Unlocked): Promise<{ entries: ImapMailboxEntry[]; raw: Buffer } | Response> => {
		const id = context.params.id ?? "";
		const entries = RECORD_ID.test(id) ? await services.mailboxStore.recordEntries(unlocked.account.id, id) : [];
		const raw = entries.length > 0 ? await services.mailboxStore.load(unlocked.account.id, unlocked.vault, id) : null;
		return raw ? { entries, raw } : context.json({ error: "Message not found" }, 404, NO_STORE);
	};

	app.get("/api/v1/mail/folders", async (context) => {
		const unlocked = await unlock(context, "mail:read");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const [folders, counts, starred] = await Promise.all([
			services.mailboxStore.mailboxes(unlocked.account.id),
			services.mailboxStore.folderCounts(unlocked.account.id),
			services.mailboxStore.flagCount(unlocked.account.id, "\\Flagged"),
		]);
		return context.json(
			{
				folders: folders.map((folder) => ({
					name: folderName(folder.name),
					specialUse: folder.specialUse,
					total: counts.get(folder.name)?.total ?? 0,
					unread: counts.get(folder.name)?.unread ?? 0,
				})),
				starred,
			},
			200,
			NO_STORE,
		);
	});

	app.get("/api/v1/mail/messages", async (context) => {
		const unlocked = await unlock(context, "mail:read");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const query = context.query();
		const label = query.get("label");
		const starred = query.get("starred");
		const folder = query.get("folder") ?? "INBOX";
		const limit = Number(query.get("limit") ?? DEFAULT_PAGE);
		const cursor = query.get("before");
		const before = cursor === null ? null : CURSOR.exec(cursor);
		const dates = range(context);

		if (dates instanceof Response) {
			return dates;
		}

		if ((label !== null && !isLabelKeyword(label)) || (starred !== null && starred !== "true") || (label !== null && starred !== null) || folder.length > 200) {
			return context.json({ error: "Send a folder, a label or starred=true" }, 400, NO_STORE);
		}

		if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAIL_API_PAGE_LIMIT || (cursor !== null && !before)) {
			return context.json({ error: `Send a limit of 1 to ${MAIL_API_PAGE_LIMIT} and a cursor from the last page` }, 400, NO_STORE);
		}

		const position = before ? { internalDate: before[1]!, recordId: before[2]! } : null;
		const keyword = starred !== null ? "\\Flagged" : label;
		const entries =
			keyword !== null
				? await services.mailboxStore.labelPage(unlocked.account.id, keyword, limit + 1, dates, position)
				: await services.mailboxStore.page(unlocked.account.id, folder, limit + 1, dates, position);
		const listed = entries.slice(0, limit);
		const last = listed.at(-1);
		return context.json(
			{
				messages: await listView(unlocked.account.id, unlocked.vault, listed),
				next: entries.length > limit && last ? `${last.internalDate}|${last.recordId}` : null,
			},
			200,
			NO_STORE,
		);
	});

	app.get("/api/v1/mail/search", async (context) => {
		const unlocked = await unlock(context, "mail:read");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const query = (context.query().get("q") ?? "").trim();
		const offset = Number(context.query().get("offset") ?? 0);

		if (!services.mailSearch) {
			return context.json({ error: "Search is unavailable on this server" }, 503, NO_STORE);
		}

		if (query.length < 1 || query.length > 500 || !Number.isSafeInteger(offset) || offset < 0) {
			return context.json({ error: "Send a search of 1 to 500 characters in q and an offset from the last page" }, 400, NO_STORE);
		}

		if (services.mailSearch.busy(unlocked.account.id)) {
			return context.json({ error: "A search is already running" }, 429, NO_STORE);
		}

		const page = await services.mailSearch.search(unlocked.account.id, unlocked.vault, query, offset);
		const entries = (await Promise.all(page.records.map((record) => services.mailboxStore.recordEntries(unlocked.account.id, record.id)))).flat();
		return context.json({ messages: await listView(unlocked.account.id, unlocked.vault, entries), next: page.next, scanned: page.scanned }, 200, NO_STORE);
	});

	app.get("/api/v1/mail/messages/:id", async (context) => {
		const unlocked = await unlock(context, "mail:read");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const found = await message(context, unlocked);

		if (found instanceof Response) {
			return found;
		}

		try {
			const email = await PostalMime.parse(found.raw, PARSE_OPTIONS);
			return context.json(
				{
					message: {
						id: context.params.id,
						...entryState(found.entries),
						from: addresses(email.from)[0] ?? null,
						to: addresses(email.to),
						cc: addresses(email.cc),
						bcc: addresses(email.bcc),
						replyTo: addresses(email.replyTo),
						subject: clean(email.subject ?? "", 1000),
						date: email.date ? new Date(email.date).toISOString() : null,
						messageId: messageIdValue(email.messageId),
						inReplyTo: messageIdValue(email.inReplyTo),
						references: (email.references ?? "").match(/<[^\s<>]{1,990}>/gu) ?? [],
						text: email.text ?? null,
						html: email.html ?? null,
						attachments: email.attachments.map((attachment, index) => ({
							index,
							filename: clean(attachment.filename ?? "", 255),
							contentType: clean(attachment.mimeType.toLowerCase(), 255),
							size: attachmentSize(attachment.content),
							inline: attachment.disposition === "inline",
							contentId: attachment.contentId ?? null,
						})),
					},
				},
				200,
				NO_STORE,
			);
		} finally {
			found.raw.fill(0);
		}
	});

	app.get("/api/v1/mail/messages/:id/raw", async (context) => {
		const unlocked = await unlock(context, "mail:read");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const found = await message(context, unlocked);

		if (found instanceof Response) {
			return found;
		}

		return new Response(new Uint8Array(found.raw), {
			headers: { ...DOWNLOAD_HEADERS, "Content-Type": "message/rfc822", "Content-Disposition": `attachment; filename="${context.params.id}.eml"` },
		});
	});

	app.get("/api/v1/mail/messages/:id/attachments/:index", async (context) => {
		const unlocked = await unlock(context, "mail:read");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const found = await message(context, unlocked);

		if (found instanceof Response) {
			return found;
		}

		try {
			const email = await PostalMime.parse(found.raw, PARSE_OPTIONS);
			const index = Number(context.params.index);
			const attachment = /^\d{1,4}$/u.test(context.params.index ?? "") ? email.attachments[index] : undefined;

			if (!attachment) {
				return context.json({ error: "Attachment not found" }, 404, NO_STORE);
			}

			const content = typeof attachment.content === "string" ? new TextEncoder().encode(attachment.content) : new Uint8Array(attachment.content);
			const filename = encodeURIComponent(clean(attachment.filename ?? `attachment-${index}`, 255));
			return new Response(content, {
				headers: {
					...DOWNLOAD_HEADERS,
					"Content-Type": /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(attachment.mimeType)
						? attachment.mimeType.toLowerCase()
						: "application/octet-stream",
					"Content-Disposition": `attachment; filename*=UTF-8''${filename}`,
				},
			});
		} finally {
			found.raw.fill(0);
		}
	});

	const applyChanges = async (context: Context, unlocked: Unlocked, ids: string[], changes: MessageChanges): Promise<Response | null> => {
		try {
			if (changes.folder !== undefined) {
				await services.mailboxStore.moveRecords(unlocked.account.id, ids, changes.folder);
			}

			if (changes.add.length > 0 || changes.remove.length > 0) {
				await services.mailboxStore.changeFlags(unlocked.account.id, ids, changes.add, changes.remove);
			}
		} catch (error) {
			if (error instanceof ImapMailboxError) {
				return context.json({ error: error.message === "Mailbox does not exist" ? "That folder does not exist" : error.message }, 400, NO_STORE);
			}

			throw error;
		}

		return null;
	};

	const batch = async (
		context: Context,
		keys: readonly string[],
	): Promise<{ unlocked: Unlocked; body: Record<string, unknown>; found: Map<string, ImapMailboxEntry[]>; missing: string[] } | Response> => {
		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415, NO_STORE);
		}

		const unlocked = await unlock(context, "mail:write");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const body = partialRecord(await requestBody(context), keys);
		const ids = body?.ids;

		if (!body || !Array.isArray(ids) || ids.length === 0 || ids.length > MAX_BATCH || !ids.every((id) => typeof id === "string" && RECORD_ID.test(id))) {
			return context.json({ error: `Send ids as a list of 1 to ${MAX_BATCH} message ids` }, 400, NO_STORE);
		}

		const wanted = new Set(ids as string[]);
		const found = new Map<string, ImapMailboxEntry[]>();

		for (const entry of await services.mailboxStore.entries(unlocked.account.id)) {
			if (wanted.has(entry.recordId)) {
				found.set(entry.recordId, [...(found.get(entry.recordId) ?? []), entry]);
			}
		}

		return { unlocked, body, found, missing: [...wanted].filter((id) => !found.has(id)) };
	};

	app.patch("/api/v1/mail/messages", async (context) => {
		const request = await batch(context, ["ids", ...CHANGE_KEYS]);

		if (request instanceof Response) {
			return request;
		}

		const { ids: _ids, ...rest } = request.body;
		const changes = messageChanges(rest);

		if (!changes) {
			return context.json({ error: CHANGE_ERROR }, 400, NO_STORE);
		}

		const updated = [...request.found.keys()];

		if (updated.length > 0) {
			const refused = await applyChanges(context, request.unlocked, updated, changes);

			if (refused) {
				return refused;
			}
		}

		return context.json({ updated, missing: request.missing }, 200, NO_STORE);
	});

	app.post("/api/v1/mail/messages/delete", async (context) => {
		const request = await batch(context, ["ids"]);

		if (request instanceof Response) {
			return request;
		}

		const deleted = [...request.found].filter(([, entries]) => entries.every((entry) => entry.mailbox === "Trash")).map(([id]) => id);
		const trash = [...request.found.keys()].filter((id) => !deleted.includes(id));

		if (deleted.length > 0) {
			await services.mailboxStore.deleteRecords(request.unlocked.account.id, deleted);
		}

		if (trash.length > 0) {
			await services.mailboxStore.moveRecords(request.unlocked.account.id, trash, "Trash");
		}

		return context.json({ trash, deleted, missing: request.missing }, 200, NO_STORE);
	});

	app.patch("/api/v1/mail/messages/:id", async (context) => {
		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415, NO_STORE);
		}

		const unlocked = await unlock(context, "mail:write");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const id = context.params.id ?? "";
		const entries = RECORD_ID.test(id) ? await services.mailboxStore.recordEntries(unlocked.account.id, id) : [];

		if (entries.length === 0) {
			return context.json({ error: "Message not found" }, 404, NO_STORE);
		}

		const changes = messageChanges(partialRecord(await requestBody(context), CHANGE_KEYS));

		if (!changes) {
			return context.json({ error: CHANGE_ERROR }, 400, NO_STORE);
		}

		const refused = await applyChanges(context, unlocked, [id], changes);

		if (refused) {
			return refused;
		}

		const updated = await services.mailboxStore.recordEntries(unlocked.account.id, id);
		return context.json({ message: (await listView(unlocked.account.id, unlocked.vault, updated))[0] ?? null }, 200, NO_STORE);
	});

	app.delete("/api/v1/mail/messages/:id", async (context) => {
		const unlocked = await unlock(context, "mail:write");

		if (unlocked instanceof Response) {
			return unlocked;
		}

		const id = context.params.id ?? "";
		const entries = RECORD_ID.test(id) ? await services.mailboxStore.recordEntries(unlocked.account.id, id) : [];

		if (entries.length === 0) {
			return context.json({ error: "Message not found" }, 404, NO_STORE);
		}

		if (entries.every((entry) => entry.mailbox === "Trash")) {
			await services.mailboxStore.deleteRecords(unlocked.account.id, [id]);
			return context.json({ id, result: "deleted" }, 200, NO_STORE);
		}

		await services.mailboxStore.moveRecords(unlocked.account.id, [id], "Trash");
		return context.json({ id, result: "trash" }, 200, NO_STORE);
	});
}
