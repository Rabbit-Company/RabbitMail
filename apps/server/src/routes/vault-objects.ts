import type { Web } from "@rabbit-company/web";
import { InvalidSummaryError, parseDateRange } from "../database/vault-object-repository.ts";
import { parseEncryptedVaultObject } from "@rabbitmail/protocol";
import { BlobNotFoundError } from "@rabbitmail/storage";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { EncryptedMessageStore } from "../services/encrypted-message-store.ts";
import { StorageQuotaExceededError, type StorageQuotaPolicy } from "../services/quota-service.ts";
import { currentAccess, currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface VaultSyncServices {
	vaultObjects: VaultObjectRepository;
	encryptedMessages: EncryptedMessageStore;
	storageQuota?: StorageQuotaPolicy;
	mailAccountMessages?: { markDeleted(ownerId: string, recordId: string): Promise<string | null> };
	remoteChanges?: { schedule(ownerId: string, accountId: string): void };
}

export function registerVaultObjectRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & VaultSyncServices): void {
	app.post("/api/v1/vault/objects", async (context) => {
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

		const body = exactRecord(await requestBody(context), ["object"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const object = parseEncryptedVaultObject(body.object);

			if (object.descriptor.purpose === "summary") {
				return context.json({ error: "Summaries are stored with their message" }, 400);
			}

			if (object.descriptor.purpose === "alias-note") {
				return context.json({ error: "Alias notes are stored with their alias" }, 400);
			}

			if (object.keyId !== account.vaultRegistration.keyId) {
				return context.json({ error: "Vault key does not belong to this account" }, 409);
			}

			const existing = await services.vaultObjects.findByDescriptor(account.id, object.descriptor);
			const reservation = services.storageQuota
				? await services.storageQuota.reserveStorage(account.id, object.payload.plaintextSize - (existing?.plaintextSize ?? 0))
				: undefined;
			let record;

			try {
				await services.encryptedMessages.putEncrypted(account.id, object);
				record = await services.vaultObjects.save(account.id, object);
				await reservation?.complete();
			} catch (error) {
				await reservation?.cancel().catch(() => undefined);
				throw error;
			}

			return context.json({ record }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof StorageQuotaExceededError) {
				return context.json({ error: error.message }, 507);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.get("/api/v1/vault/objects", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const limitValue = context.query().get("limit");
		const limit = limitValue === null ? 100 : Number(limitValue);
		const offset = Number(context.query().get("offset") ?? 0);
		const scope = context.query().get("scope");
		const key = context.query().get("key");

		if (key !== null) {
			if (!/^[\x21-\x7e]{1,512}$/u.test(key) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
				return context.json({ error: "Send a key and a limit of up to 100" }, 400);
			}

			return context.json({ records: await services.vaultObjects.listByKey(account.id, key, limit) }, 200, { "Cache-Control": "no-store" });
		}

		if (scope !== null && scope !== "other-accounts") {
			return context.json({ error: "Unknown scope" }, 400);
		}

		try {
			const records = await services.vaultObjects.list(
				account.id,
				limit,
				offset,
				parseDateRange(context.query().get("since"), context.query().get("until")),
				scope === "other-accounts" ? `native:${account.id}` : null,
			);
			return context.json({ records }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof RangeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.post("/api/v1/vault/summaries", async (context) => {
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

		const body = exactRecord(await requestBody(context), ["ids"]);
		const ids = body?.ids;

		if (!Array.isArray(ids) || ids.length > 100 || ids.some((id) => typeof id !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(id))) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const found = await services.vaultObjects.summaries(account.id, ids as string[]);
		return context.json({ summaries: Object.fromEntries(found) }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/vault/objects/:id/summary", async (context) => {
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

		const body = exactRecord(await requestBody(context), ["summary"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const summary = parseEncryptedVaultObject(body.summary);

			if (!(await services.vaultObjects.saveSummary(account.id, context.params.id ?? "", summary))) {
				return context.json({ error: "Vault object not found" }, 404);
			}

			return new Response(null, { status: 204 });
		} catch (error) {
			if (error instanceof InvalidSummaryError || error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.get("/api/v1/vault/objects/:id", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const record = await services.vaultObjects.find(account.id, context.params.id ?? "");

		if (!record) {
			return context.json({ error: "Vault object not found" }, 404);
		}

		try {
			const object = await services.encryptedMessages.get(account.id, record.descriptor);
			return context.json({ record, object }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof BlobNotFoundError) {
				return context.json({ error: "Vault object not found" }, 404);
			}

			throw error;
		}
	});

	app.delete("/api/v1/vault/objects/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const access = await currentAccess(context, services);

		if (!access) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const account = access.account;
		const record = await services.vaultObjects.find(account.id, context.params.id ?? "");

		if (!record) {
			return context.json({ error: "Vault object not found" }, 404);
		}

		if (access.delegate && services.sharedMailboxes) {
			const member = await services.sharedMailboxes.member(access.delegate.memberId);
			await services.sharedMailboxes.record(account.id, member?.email ?? "", "deleted", "record", [record.id]);
		}

		const remoteAccount = await services.mailAccountMessages?.markDeleted(account.id, record.id);
		await services.encryptedMessages.delete(account.id, record.descriptor);
		await services.vaultObjects.delete(account.id, record.id);

		if (remoteAccount) {
			services.remoteChanges?.schedule(account.id, remoteAccount);
		}

		return new Response(null, { status: 204 });
	});
}
