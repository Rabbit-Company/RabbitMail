import type { Context, Web } from "@rabbit-company/web";
import { timingSafeEqual } from "node:crypto";
import { createKeyChallenge } from "@rabbitmail/vault";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import {
	currentAccount,
	exactRecord,
	issuedSession,
	jsonRequest,
	originAllowed,
	publicAccount,
	requestBody,
	sessionCookie,
	type AuthRouteConfig,
	type AuthServices,
} from "./auth.ts";

export interface VaultKeyServices {
	vaultKeys: VaultKeyRepository;
	vaultObjects: VaultObjectRepository;
	aliases?: { noteKeyCounts(accountId: string): Promise<Map<string, number>> };
}

const CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;

function digest(value: Uint8Array): Buffer {
	return Buffer.from(new Bun.CryptoHasher("sha256").update(value).digest());
}

export function registerVaultKeyRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & VaultKeyServices): void {
	const challenges = new Map<string, { keyId: string; digest: Buffer; expires: number }>();

	async function zeroAccessAccount(context: Context, mutation: boolean) {
		if (mutation && !originAllowed(context, config)) {
			return { response: context.json({ error: "Origin is not allowed" }, 403) };
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return { response: context.json({ error: "Authentication required" }, 401) };
		}

		if ((await services.vaultKeys.mode(account.id)) !== "zero-access") {
			return { response: context.json({ error: "Only a zero-access mailbox replaces its key from the client" }, 409) };
		}

		return { account };
	}

	async function keyCounts(accountId: string): Promise<Map<string, number>> {
		const counts = await services.vaultObjects.keyCounts(accountId);

		for (const [keyId, total] of (await services.aliases?.noteKeyCounts(accountId)) ?? []) {
			counts.set(keyId, (counts.get(keyId) ?? 0) + total);
		}

		return counts;
	}

	async function status(accountId: string, keyId: string, previous: string[]) {
		const counts = await keyCounts(accountId);
		return {
			keyId,
			previousKeys: previous.map((id) => ({ keyId: id, objects: counts.get(id) ?? 0 })),
		};
	}

	app.get("/api/v1/auth/key-replacement", async (context) => {
		const { account, response } = await zeroAccessAccount(context, false);

		if (!account) {
			return response;
		}

		const registration = account.vaultRegistration;
		return context.json(
			await status(
				account.id,
				registration.keyId,
				(registration.previousKeys ?? []).map((key) => key.keyId),
			),
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.post("/api/v1/auth/key-replacement/challenge", async (context) => {
		const { account, response } = await zeroAccessAccount(context, true);

		if (!account) {
			return response;
		}

		const now = Date.now();

		for (const [id, entry] of challenges) {
			if (entry.expires < now) {
				challenges.delete(id);
			}
		}

		const { challenge, secret } = await createKeyChallenge(account.vaultRegistration, account.id);
		challenges.set(account.id, { keyId: account.vaultRegistration.keyId, digest: digest(secret), expires: now + CHALLENGE_LIFETIME_MS });
		secret.fill(0);
		return context.json({ challenge }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/auth/key-replacement", async (context) => {
		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const { account, response } = await zeroAccessAccount(context, true);

		if (!account) {
			return response;
		}

		const body = exactRecord(await requestBody(context), ["answer", "vaultRegistration"]);
		const pending = challenges.get(account.id);
		challenges.delete(account.id);

		if (!body || typeof body.answer !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(body.answer)) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const answer = digest(Buffer.from(body.answer, "base64url"));

		if (!pending || pending.expires < Date.now() || pending.keyId !== account.vaultRegistration.keyId || !timingSafeEqual(answer, pending.digest)) {
			return context.json({ error: "The proof of the current key is missing, expired or wrong" }, 403);
		}

		const inUse = [...(await keyCounts(account.id)).entries()].filter(([, total]) => total > 0).map(([keyId]) => keyId);
		let updated;

		try {
			updated = await services.accounts.replaceVaultKey(account.id, body.vaultRegistration, inUse);
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		if (!updated) {
			return context.json({ error: "Authentication required" }, 401);
		}

		await services.sessions.deleteForAccount(account.id);
		const session = await services.sessions.create(account.id);
		return context.json({ account: await publicAccount(updated, services), ...issuedSession(context, session) }, 200, {
			"Cache-Control": "no-store",
			"Set-Cookie": sessionCookie(session.token, config, context.req),
		});
	});

	app.delete("/api/v1/auth/key-replacement/previous/:keyId", async (context) => {
		const { account, response } = await zeroAccessAccount(context, true);

		if (!account) {
			return response;
		}

		const keyId = context.params.keyId ?? "";
		const previous = (account.vaultRegistration.previousKeys ?? []).map((key) => key.keyId);

		if (!previous.includes(keyId)) {
			return context.json({ error: "This key is not an earlier key of the mailbox" }, 404);
		}

		if (((await keyCounts(account.id)).get(keyId) ?? 0) > 0) {
			return context.json({ error: "Stored mail still uses this key" }, 409);
		}

		const updated = await services.accounts.retireVaultKey(account.id, keyId);
		return context.json({ account: updated ? await publicAccount(updated, services) : null }, 200, { "Cache-Control": "no-store" });
	});
}
