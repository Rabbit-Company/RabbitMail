import { decodeMailSummary, type MailSummary } from "@rabbitmail/protocol";
import { decryptVaultObject, type UnlockedVault } from "@rabbitmail/vault";
import { headerText, headerValues, messageIds, parseMessage } from "./message.ts";
import { changesResponse, currentState } from "./state.ts";
import { LIMITS, invalid, stringList, type JmapCall, type Json, type JsonObject, type Method } from "./types.ts";

const KEY_CACHE_LIMIT = 200;
const BACKFILL_BATCH = 200;
const BACKFILL_BUDGET_MS = 1500;
const keys = new Map<string, CryptoKey>();
const running = new Set<string>();

async function threadKey(accountId: string, vault: UnlockedVault): Promise<CryptoKey> {
	const cacheId = `${accountId}\n${vault.keyId}`;
	const cached = keys.get(cacheId);

	if (cached) {
		return cached;
	}

	const { mlKemSeed, x448SecretKey } = vault.privateIngestionKey;
	const material = new Uint8Array(mlKemSeed.length + x448SecretKey.length);
	material.set(mlKemSeed);
	material.set(x448SecretKey, mlKemSeed.length);

	try {
		const base = await crypto.subtle.importKey("raw", material, "HKDF", false, ["deriveKey"]);
		const key = await crypto.subtle.deriveKey(
			{ name: "HKDF", hash: "SHA-512", salt: new TextEncoder().encode(`rabbitmail jmap threads ${vault.keyId}`), info: new TextEncoder().encode(accountId) },
			base,
			{ name: "HMAC", hash: "SHA-256", length: 256 },
			false,
			["sign"],
		);

		if (keys.size >= KEY_CACHE_LIMIT) {
			keys.delete(keys.keys().next().value!);
		}

		keys.set(cacheId, key);
		return key;
	} finally {
		material.fill(0);
	}
}

export function baseSubject(subject: string): string {
	let text = subject.replace(/\s+/gu, " ").trim().toLowerCase();

	for (;;) {
		const next = text
			.replace(/^(?:re|fwd?|aw|wg|sv|vs|tr|odp)(?:\[\d+\])?\s*:\s*/u, "")
			.replace(/^\[[^\]]{1,60}\]\s*/u, "")
			.replace(/\s*\(fwd\)$/u, "");

		if (next === text) {
			return text;
		}

		text = next;
	}
}

function cleanId(value: string): string {
	return value.trim().replace(/^<|>$/gu, "").trim();
}

export interface ThreadSource {
	subject: string;
	ids: string[];
}

function sourceFromSummary(summary: MailSummary): ThreadSource {
	return { subject: summary.subject, ids: [summary.messageId, summary.inReplyTo, ...summary.references].filter((id): id is string => typeof id === "string") };
}

function sourceFromRaw(raw: Uint8Array): ThreadSource {
	const message = parseMessage(raw);
	const ids = ["message-id", "in-reply-to", "references"].flatMap((name) => headerValues(message, name).flatMap((value) => messageIds(value) ?? []));
	return { subject: headerText(headerValues(message, "subject").at(-1) ?? ""), ids };
}

async function digests(call: JmapCall, source: ThreadSource): Promise<string[]> {
	const key = await threadKey(call.accountId, call.vault);
	const subject = baseSubject(source.subject);
	const found: string[] = [];

	for (const id of new Set(source.ids.map(cleanId).filter(Boolean))) {
		const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${subject}\n${id}`));
		found.push(Buffer.from(signed).toString("base64url").slice(0, 40));

		if (found.length >= 100) {
			break;
		}
	}

	return found;
}

export async function summariesOf(call: JmapCall, ids: string[]): Promise<Map<string, MailSummary | null>> {
	const sealed = await call.services.vaultObjects.summaries(call.accountId, ids);
	const found = new Map<string, MailSummary | null>();

	for (const id of ids) {
		const encrypted = sealed.get(id);
		let summary: MailSummary | null = null;

		if (encrypted) {
			try {
				const plain = await decryptVaultObject(call.vault, encrypted);

				try {
					summary = decodeMailSummary(plain);
				} finally {
					plain.fill(0);
				}
			} catch {
				summary = null;
			}
		}

		found.set(id, summary);
	}

	return found;
}

async function assign(call: JmapCall, ids: string[]): Promise<Map<string, string>> {
	const assigned = new Map<string, string>();
	const summaries = await summariesOf(call, ids);

	for (const id of ids) {
		let source: ThreadSource | null = null;
		const summary = summaries.get(id);

		if (summary) {
			source = sourceFromSummary(summary);
		} else {
			const raw = await call.services.mailboxStore.load(call.accountId, call.vault, id).catch(() => null);

			if (raw) {
				try {
					source = sourceFromRaw(raw);
				} catch {
					source = null;
				} finally {
					raw.fill(0);
				}
			}
		}

		const thread = await call.services.mailboxStore.assignThread(call.accountId, id, source ? await digests(call, source) : []);

		if (thread) {
			assigned.set(id, thread);
		}
	}

	return assigned;
}

export async function threadIds(call: JmapCall, recordIds: string[]): Promise<Map<string, string>> {
	const known = await call.services.mailboxStore.threadsOf(call.accountId, recordIds);
	const missing = recordIds.filter((id) => !known.has(id));

	if (missing.length > 0) {
		for (const [id, thread] of await assign(call, missing)) {
			known.set(id, thread);
		}
	}

	return known;
}

async function backfill(call: JmapCall, budgetMs: number): Promise<boolean> {
	const started = Date.now();

	for (;;) {
		const pending = await call.services.mailboxStore.unthreaded(call.accountId, BACKFILL_BATCH);

		if (pending.length === 0) {
			return true;
		}

		const assigned = await assign(call, pending);

		if (assigned.size === 0 || Date.now() - started > budgetMs) {
			return assigned.size === 0;
		}
	}
}

export async function ensureThreads(call: JmapCall): Promise<void> {
	if (running.has(call.accountId)) {
		return;
	}

	running.add(call.accountId);
	let complete = false;

	try {
		complete = await backfill(call, BACKFILL_BUDGET_MS);
	} catch {
		complete = true;
	}

	if (complete) {
		running.delete(call.accountId);
		return;
	}

	void backfill(call, 10 * 60 * 1000)
		.catch(() => undefined)
		.finally(() => running.delete(call.accountId));
}

export const threadGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");

	if (!ids) {
		throw invalid("ids is needed");
	}

	if (ids.length > LIMITS.maxObjectsInGet) {
		throw invalid(`At most ${LIMITS.maxObjectsInGet} ids can be read at once`);
	}

	const properties = stringList(args.properties, "properties");
	const members = await call.services.mailboxStore.threadMembers(call.accountId, ids);
	const list: Json[] = [];
	const notFound: string[] = [];

	for (const id of new Set(ids)) {
		const emailIds = members.get(id);

		if (!emailIds || emailIds.length === 0) {
			notFound.push(id);
			continue;
		}

		const thread: JsonObject = { id };

		if (!properties || properties.includes("emailIds")) {
			thread.emailIds = emailIds;
		}

		list.push(thread);
	}

	return { accountId: call.accountId, state: await currentState(call, "thread"), list, notFound };
};

export const threadChanges: Method = async (call, args) => (await changesResponse(call, "thread", args)).response;
