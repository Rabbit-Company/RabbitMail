import type { Context, Web } from "@rabbit-company/web";
import { cleanLabelName, DEFAULT_LABEL_COLOR, fallbackLabel, isLabelKeyword, keywordForLabel, validLabelColor, type MailLabel } from "@rabbitmail/protocol";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import { parseDateRange, type DateRange, type VaultObjectRepository } from "../database/vault-object-repository.ts";
import { ImapMailboxError, type ImapMailboxStore } from "../imap/mailbox-store.ts";
import type { SignatureRepository } from "../database/signature-repository.ts";
import { LabelError, type LabelRepository } from "../database/label-repository.ts";
import { composeRawMail } from "../mail/smtp-sender.ts";
import { DEFAULT_MAX_MESSAGE_BYTES, eraseOutgoingAttachments, MessageTooLargeError, maxSendRequestBytes, parseOutgoingMailMessage } from "../mail/types.ts";
import { StorageQuotaExceededError } from "../services/quota-service.ts";
import type { StorageUsage } from "../services/quota-service.ts";
import type { MailSearch } from "../services/mail-search.ts";
import {
	BODY_TOO_LARGE,
	currentAccess,
	currentAccount,
	exactRecord,
	jsonRequest,
	limitedRequestBody,
	originAllowed,
	requestBody,
	type AuthRouteConfig,
	type AuthServices,
	type CurrentAccess,
} from "./auth.ts";
import type { SharedAction } from "../database/shared-mailbox-repository.ts";

export interface MailboxServices {
	mailboxStore: ImapMailboxStore;
	mailboxStorageUsage?: (accountId: string) => Promise<StorageUsage>;
	vaultKeys?: VaultKeyRepository;
	signatures?: SignatureRepository;
	maxMessageBytes?: () => number;
	mailSearch?: MailSearch;
	vaultObjects?: VaultObjectRepository;
	labels?: LabelRepository;
}

export interface LabelSummary extends MailLabel {
	saved: boolean;
	total: number;
	unread: number;
}

const RECORD_ID = /^[a-zA-Z0-9_-]{43}$/u;

const MAX_IDS = 500;
const PAGE_LIMIT = 200;

function recordIds(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IDS || value.some((id) => typeof id !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(id))) {
		return null;
	}

	return [...new Set(value as string[])];
}

function strings(value: unknown): string[] | null {
	return Array.isArray(value) && value.length <= 50 && value.every((item) => typeof item === "string") ? (value as string[]) : null;
}

async function labelSummaries(services: MailboxServices, accountId: string, range: DateRange = {}): Promise<LabelSummary[]> {
	const [saved, counts] = await Promise.all([services.labels?.list(accountId) ?? [], services.mailboxStore.labelCounts(accountId, range)]);
	const known = new Set(saved.map((label) => label.keyword));
	const found = [...counts.keys()].filter((keyword) => !known.has(keyword)).sort((left, right) => left.localeCompare(right));
	return [...saved.map((label) => ({ ...label, saved: true })), ...found.map((keyword) => ({ ...fallbackLabel(keyword), saved: false }))].map((label) => ({
		...label,
		total: counts.get(label.keyword)?.total ?? 0,
		unread: counts.get(label.keyword)?.unread ?? 0,
	}));
}

export function registerMailboxRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & MailboxServices): void {
	if (services.mailboxStorageUsage) {
		app.get("/api/v1/mailbox/storage", async (context) => {
			const account = await currentAccount(context, services);

			if (!account) return context.json({ error: "Authentication required" }, 401);
			return context.json(await services.mailboxStorageUsage!(account.id), 200, { "Cache-Control": "no-store" });
		});
	}

	app.post("/api/v1/mailbox/empty-trash", async (context) => {
		if (!originAllowed(context, config)) return context.json({ error: "Origin is not allowed" }, 403);
		const access = await currentAccess(context, services);

		if (!access) return context.json({ error: "Authentication required" }, 401);
		const account = access.account;
		const trash = access.delegate ? (await services.mailboxStore.messages(account.id, "Trash")).map((message) => message.recordId) : [];
		const deleted = await services.mailboxStore.emptyTrash(account.id);
		await recordShared(access, "deleted", trash);
		return context.json({ deleted }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/mailbox/search", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const value = await requestBody(context);
		const body = exactRecord(value, value !== null && typeof value === "object" && "offset" in value ? ["query", "offset"] : ["query"]);
		const offset = body?.offset ?? 0;

		if (!body || typeof body.query !== "string" || !body.query.trim() || body.query.length > 200 || !Number.isSafeInteger(offset) || (offset as number) < 0) {
			return context.json({ error: "Send a search of up to 200 characters" }, 400);
		}

		const vault = services.mailSearch ? await services.vaultKeys?.unlock(account.id) : null;

		if (!services.mailSearch || !vault) {
			return context.json({ error: "The server cannot read a zero-access mailbox, so it cannot search it" }, 409);
		}

		if (services.mailSearch.busy(account.id)) {
			return context.json({ error: "A search is already running" }, 429);
		}

		const page = await services.mailSearch.search(account.id, vault, body.query, offset as number);
		return context.json(page, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/mailbox", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		let range: DateRange;

		try {
			range = parseDateRange(context.query().get("since"), context.query().get("until"));
		} catch (error) {
			if (error instanceof RangeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		const vault = await services.vaultKeys?.unlock(account.id);

		if (vault) {
			await services.mailboxStore.sync(account.id, vault);
		}

		const [folders, entries, unindexed] = await Promise.all([
			services.mailboxStore.mailboxes(account.id),
			services.mailboxStore.entries(account.id),
			services.mailboxStore.unindexed(account.id),
		]);

		return context.json(
			{
				folders: folders.map((folder) => ({ name: folder.name, specialUse: folder.specialUse })),
				messages: entries
					.filter((entry) => entry.internalDate >= (range.since ?? "") && entry.internalDate < (range.until ?? "9999"))
					.map((entry) => ({
						id: entry.recordId,
						folder: entry.mailbox,
						flags: entry.flags,
						internalDate: entry.internalDate,
						size: entry.size,
					})),
				unindexed,
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	const vaultObjects = services.vaultObjects;

	if (vaultObjects) {
		app.get("/api/v1/mailbox/overview", async (context) => {
			const account = await currentAccount(context, services);

			if (!account) {
				return context.json({ error: "Authentication required" }, 401);
			}

			let range: DateRange;

			try {
				range = parseDateRange(context.query().get("since"), context.query().get("until"));
			} catch (error) {
				if (error instanceof RangeError) {
					return context.json({ error: error.message }, 400);
				}

				throw error;
			}

			const vault = await services.vaultKeys?.unlock(account.id);

			if (vault) {
				await services.mailboxStore.sync(account.id, vault);
			}

			const [folders, counts, unindexed, labels, starred] = await Promise.all([
				services.mailboxStore.mailboxes(account.id),
				services.mailboxStore.folderCounts(account.id, range),
				services.mailboxStore.unindexed(account.id),
				labelSummaries(services, account.id, range),
				services.mailboxStore.flagCount(account.id, "\\Flagged", range),
			]);

			return context.json(
				{
					folders: folders.map((folder) => ({
						name: folder.name,
						specialUse: folder.specialUse,
						total: counts.get(folder.name)?.total ?? 0,
						unread: counts.get(folder.name)?.unread ?? 0,
					})),
					unindexed: await vaultObjects.findMany(account.id, unindexed.slice(0, PAGE_LIMIT)),
					labels,
					starred,
				},
				200,
				{ "Cache-Control": "no-store" },
			);
		});

		app.get("/api/v1/mailbox/page", async (context) => {
			const account = await currentAccount(context, services);

			if (!account) {
				return context.json({ error: "Authentication required" }, 401);
			}

			const query = context.query();
			const folder = query.get("folder") ?? "";
			const label = query.get("label");
			const view = query.get("view");
			const limit = Number(query.get("limit") ?? PAGE_LIMIT);
			const cursor = query.get("before");
			const before = cursor === null ? null : /^([0-9T:.Z+-]{10,32})\|([a-zA-Z0-9_-]{43})$/u.exec(cursor);
			let range: DateRange;

			try {
				range = parseDateRange(query.get("since"), query.get("until"));
			} catch (error) {
				if (error instanceof RangeError) {
					return context.json({ error: error.message }, 400);
				}

				throw error;
			}

			if (view !== null ? view !== "starred" : label !== null ? !isLabelKeyword(label) : !folder || folder.length > 200) {
				return context.json({ error: "Send a folder, a label or the starred view" }, 400);
			}

			if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_LIMIT || (cursor !== null && !before)) {
				return context.json({ error: "Send a folder, a limit of up to 200 and a valid cursor" }, 400);
			}

			const position = before ? { internalDate: before[1]!, recordId: before[2]! } : null;
			const entries =
				view !== null || label !== null
					? await services.mailboxStore.labelPage(account.id, view !== null ? "\\Flagged" : (label ?? ""), limit + 1, range, position)
					: await services.mailboxStore.page(account.id, folder, limit + 1, range, position);
			const listed = entries.slice(0, limit);
			const last = listed.at(-1);

			return context.json(
				{
					messages: listed.map((entry) => ({
						id: entry.recordId,
						folder: entry.mailbox,
						flags: entry.flags,
						internalDate: entry.internalDate,
						size: entry.size,
					})),
					records: await vaultObjects.findMany(
						account.id,
						listed.map((entry) => entry.recordId),
					),
					next: entries.length > limit && last ? `${last.internalDate}|${last.recordId}` : null,
				},
				200,
				{ "Cache-Control": "no-store" },
			);
		});
	}

	app.post("/api/v1/mail/drafts", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const maxMessageBytes = services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES;
		const body = await limitedRequestBody(context, maxSendRequestBytes(maxMessageBytes));

		if (body === BODY_TOO_LARGE) {
			return context.json({ error: new MessageTooLargeError(maxMessageBytes).message }, 413);
		}

		if (typeof body !== "object" || body === null || Array.isArray(body)) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const { draftId, ...fields } = body as Record<string, unknown>;

		if (draftId !== undefined && draftId !== null && (typeof draftId !== "string" || !RECORD_ID.test(draftId))) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		let message;

		try {
			message = parseOutgoingMailMessage(fields, { allowFrom: true, draft: true, maxMessageBytes });
		} catch (error) {
			if (error instanceof MessageTooLargeError) {
				return context.json({ error: error.message }, 413);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		const now = new Date();
		let stored;

		try {
			const composed = await composeRawMail({ email: message.from ?? account.email, displayName: account.displayName ?? "" }, message, now, undefined, {
				keepBcc: true,
			});

			try {
				stored = await services.mailboxStore.append(account.id, account.vaultRegistration, "Drafts", composed.raw, ["\\Draft", "\\Seen"], now);
			} finally {
				composed.raw.fill(0);
			}
		} catch (error) {
			if (error instanceof StorageQuotaExceededError) {
				return context.json({ error: error.message }, 507);
			}

			throw error;
		} finally {
			eraseOutgoingAttachments(message);
		}

		if (typeof draftId === "string" && draftId !== stored.recordId) {
			const mailboxes = await services.mailboxStore.recordMailboxes(account.id, draftId);

			if (mailboxes.length > 0 && mailboxes.every((mailbox) => mailbox === "Drafts")) {
				await services.mailboxStore.deleteRecords(account.id, [draftId]);
			}
		}

		return context.json({ draft: { id: stored.recordId } }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/settings/signature", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ signature: (await services.signatures?.get(account.id)) ?? "" }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/settings/signature", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		if (!services.signatures) {
			return context.json({ error: "Signatures are unavailable" }, 503);
		}

		const body = exactRecord(await requestBody(context), ["signature"]);

		if (!body || typeof body.signature !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			await services.signatures.set(account.id, body.signature);
		} catch (error) {
			if (error instanceof RangeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		return context.json({ signature: body.signature }, 200, { "Cache-Control": "no-store" });
	});

	const recordShared = async (access: CurrentAccess, action: SharedAction, ids: string[]) => {
		if (!access.delegate || !services.sharedMailboxes || ids.length === 0) {
			return;
		}

		const member = await services.sharedMailboxes.member(access.delegate.memberId);
		await services.sharedMailboxes.record(access.account.id, member?.email ?? "", action, "record", ids);
	};

	const change = (
		path: string,
		keys: string[],
		apply: (accountId: string, ids: string[], body: Record<string, unknown>) => Promise<boolean>,
		action?: (body: Record<string, unknown>) => SharedAction | null,
	) => {
		app.post(path, async (context) => {
			if (!originAllowed(context, config)) {
				return context.json({ error: "Origin is not allowed" }, 403);
			}

			if (!jsonRequest(context)) {
				return context.json({ error: "Content-Type must be application/json" }, 415);
			}

			const access = await currentAccess(context, services);

			if (!access) {
				return context.json({ error: "Authentication required" }, 401);
			}

			const account = access.account;
			const body = exactRecord(await requestBody(context), keys);
			const ids = body ? recordIds(body.ids ?? (body.messages as unknown[] | undefined)?.map((message) => (message as { id?: unknown } | null)?.id)) : null;

			if (!body || !ids) {
				return context.json({ error: "Request body is invalid" }, 400);
			}

			try {
				if (!(await apply(account.id, ids, body))) {
					return context.json({ error: "Request body is invalid" }, 400);
				}
			} catch (error) {
				if (error instanceof ImapMailboxError) {
					return context.json({ error: error.message }, 400);
				}

				throw error;
			}

			const shared = action?.(body);

			if (shared) {
				await recordShared(access, shared, ids);
			}

			return context.json({ success: true }, 200, { "Cache-Control": "no-store" });
		});
	};

	const labelStore = services.labels;

	if (labelStore) {
		const labelInput = async (context: Context) => {
			const body = exactRecord(await requestBody(context), ["name", "color"]);
			const name = cleanLabelName(body?.name);
			const color = body?.color === undefined ? DEFAULT_LABEL_COLOR : body.color;
			return name && validLabelColor(color) ? { name, color } : null;
		};
		const writable = async (context: Context) => {
			if (!originAllowed(context, config)) {
				return { response: context.json({ error: "Origin is not allowed" }, 403) };
			}

			if (!jsonRequest(context)) {
				return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
			}

			const account = await currentAccount(context, services);
			return account ? { account } : { response: context.json({ error: "Authentication required" }, 401) };
		};

		app.get("/api/v1/labels", async (context) => {
			const account = await currentAccount(context, services);

			if (!account) {
				return context.json({ error: "Authentication required" }, 401);
			}

			return context.json({ labels: await labelSummaries(services, account.id) }, 200, { "Cache-Control": "no-store" });
		});

		app.post("/api/v1/labels", async (context) => {
			const { account, response } = await writable(context);

			if (!account) {
				return response;
			}

			const input = await labelInput(context);

			if (!input) {
				return context.json({ error: "Give the label a name of up to 40 characters and a color" }, 400);
			}

			const keyword = keywordForLabel(input.name);

			if (!keyword) {
				return context.json({ error: "Choose a shorter name, or one that does not start with $" }, 400);
			}

			if ((await labelStore.list(account.id)).some((label) => label.keyword === keyword)) {
				return context.json({ error: "There is already a label with this name" }, 409);
			}

			try {
				return context.json({ label: await labelStore.save(account.id, { keyword, ...input }) }, 201, { "Cache-Control": "no-store" });
			} catch (error) {
				if (error instanceof LabelError) {
					return context.json({ error: error.message }, 409);
				}

				throw error;
			}
		});

		app.put("/api/v1/labels/:keyword", async (context) => {
			const { account, response } = await writable(context);

			if (!account) {
				return response;
			}

			const keyword = context.params.keyword ?? "";
			const input = await labelInput(context);

			if (!isLabelKeyword(keyword)) {
				return context.json({ error: "Label not found" }, 404);
			}

			if (!input) {
				return context.json({ error: "Give the label a name of up to 40 characters and a color" }, 400);
			}

			try {
				return context.json({ label: await labelStore.save(account.id, { keyword, ...input }) }, 200, { "Cache-Control": "no-store" });
			} catch (error) {
				if (error instanceof LabelError) {
					return context.json({ error: error.message }, 409);
				}

				throw error;
			}
		});

		app.delete("/api/v1/labels/:keyword", async (context) => {
			if (!originAllowed(context, config)) {
				return context.json({ error: "Origin is not allowed" }, 403);
			}

			const account = await currentAccount(context, services);

			if (!account) {
				return context.json({ error: "Authentication required" }, 401);
			}

			const keyword = context.params.keyword ?? "";

			if (!isLabelKeyword(keyword)) {
				return context.json({ error: "Label not found" }, 404);
			}

			const removed = await labelStore.remove(account.id, keyword);
			const messages = await services.mailboxStore.removeKeyword(account.id, keyword);

			if (!removed && messages === 0) {
				return context.json({ error: "Label not found" }, 404);
			}

			return context.json({ success: true, messages }, 200, { "Cache-Control": "no-store" });
		});
	}

	change("/api/v1/mailbox/flags", ["ids", "add", "remove"], async (accountId, ids, body) => {
		const add = strings(body.add);
		const remove = strings(body.remove);

		if (!add || !remove) {
			return false;
		}

		await services.mailboxStore.changeFlags(accountId, ids, add, remove);
		return true;
	});

	change(
		"/api/v1/mailbox/move",
		["ids", "folder"],
		async (accountId, ids, body) => {
			if (typeof body.folder !== "string") {
				return false;
			}

			await services.mailboxStore.moveRecords(accountId, ids, body.folder);
			return true;
		},
		(body) => (body.folder === "Trash" ? "trashed" : null),
	);

	change(
		"/api/v1/mailbox/delete",
		["ids"],
		async (accountId, ids) => {
			await services.mailboxStore.deleteRecords(accountId, ids);
			return true;
		},
		() => "deleted",
	);

	change("/api/v1/mailbox/index", ["messages"], async (accountId, _ids, body) => {
		const messages = body.messages as unknown[];

		for (const value of messages) {
			const message = exactRecord(value, ["id", "folder", "flags", "internalDate", "size"]);
			const flags = message ? strings(message.flags) : null;

			if (
				!message ||
				!flags ||
				typeof message.id !== "string" ||
				typeof message.folder !== "string" ||
				typeof message.internalDate !== "string" ||
				typeof message.size !== "number"
			) {
				return false;
			}

			await services.mailboxStore.indexRecord(accountId, message.id, message.folder, flags, new Date(message.internalDate), message.size);
		}

		return true;
	});
}
