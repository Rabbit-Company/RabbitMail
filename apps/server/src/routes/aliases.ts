import type { Context, Web } from "@rabbit-company/web";
import type { ApiKeyRepository } from "../database/api-key-repository.ts";
import { MailRoutingError, validAliasNote, type AliasRepository, type MailAlias } from "../database/mail-routing-repository.ts";
import { currentAccount, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";
import { apiKeyAccess, bearerSecret } from "./send-api.ts";

export interface AliasServices {
	aliases: AliasRepository;
	apiKeys?: ApiKeyRepository;
}

const noStore = { "Cache-Control": "no-store" };
const CREATE_WINDOW_MS = 60 * 60 * 1000;
const CREATE_LIMIT = 20;
const ALIAS_LIMIT = 100;

function partialRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}

	const record = value as Record<string, unknown>;
	return Object.keys(record).every((key) => keys.includes(key)) ? record : null;
}

function aliasView(alias: MailAlias) {
	return {
		address: alias.address,
		createdAt: alias.createdAt,
		createdBy: alias.createdBy,
		enabled: alias.enabled,
		note: alias.note ? JSON.parse(alias.note) : null,
		received: alias.received,
		refused: alias.refused,
		lastReceivedAt: alias.lastReceivedAt,
	};
}

export function registerAliasRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & AliasServices): void {
	const created = new Map<string, number[]>();

	const owner = async (context: Context, mutation: boolean) => {
		const secret = bearerSecret(context);
		const apiKey = secret.startsWith("rmk_");

		if (mutation && !apiKey && !originAllowed(context, config)) {
			return { response: context.json({ error: "Origin is not allowed" }, 403) };
		}

		if (mutation && context.req.method !== "DELETE" && !jsonRequest(context)) {
			return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
		}

		if (apiKey) {
			const access = services.apiKeys ? await apiKeyAccess({ apiKeys: services.apiKeys, accounts: services.accounts }, secret, "aliases") : null;

			if (access === "scope") {
				return { response: context.json({ error: "This API key cannot manage aliases" }, 403, noStore) };
			}

			return access
				? { account: access.account }
				: { response: context.json({ error: "API key is invalid" }, 401, { ...noStore, "WWW-Authenticate": 'Bearer realm="RabbitMail"' }) };
		}

		const account = await currentAccount(context, services);
		return account ? { account } : { response: context.json({ error: "Authentication required" }, 401) };
	};

	const state = async (accountId: string) => ({
		aliases: (await services.aliases.list(accountId)).map(aliasView),
		domains: await services.aliases.privateDomains(accountId),
		limit: ALIAS_LIMIT,
	});

	const failure = (context: Context, error: unknown) => {
		if (error instanceof MailRoutingError) {
			return context.json({ error: error.message }, 400);
		}

		throw error;
	};

	app.get("/api/v1/aliases", async (context) => {
		const { account, response } = await owner(context, false);
		return response ?? context.json(await state(account.id), 200, noStore);
	});

	app.post("/api/v1/aliases", async (context) => {
		const { account, response } = await owner(context, true);

		if (response) {
			return response;
		}

		const body = partialRecord(await requestBody(context), ["domain", "prefix"]);

		if (!body || (body.domain !== undefined && typeof body.domain !== "string") || (body.prefix !== undefined && typeof body.prefix !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const now = Date.now();
		const recent = (created.get(account.id) ?? []).filter((time) => now - time < CREATE_WINDOW_MS);

		if (recent.length >= CREATE_LIMIT) {
			return context.json({ error: `You can create at most ${CREATE_LIMIT} aliases an hour` }, 429);
		}

		try {
			const alias = await services.aliases.createPrivate(account.id, {
				...(typeof body.domain === "string" && { domain: body.domain }),
				...(typeof body.prefix === "string" && { prefix: body.prefix }),
			});
			created.set(account.id, [...recent, now]);
			return context.json({ ...(await state(account.id)), created: aliasView(alias) }, 201, noStore);
		} catch (error) {
			return failure(context, error);
		}
	});

	app.patch("/api/v1/aliases/:address", async (context) => {
		const { account, response } = await owner(context, true);

		if (response) {
			return response;
		}

		const address = decodeURIComponent(context.params.address ?? "")
			.trim()
			.toLowerCase();
		const body = partialRecord(await requestBody(context), ["enabled", "note"]);

		if (!body || (body.enabled !== undefined && typeof body.enabled !== "boolean") || (body.enabled === undefined && body.note === undefined)) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const note =
				body.note === undefined ? undefined : body.note === null ? null : validAliasNote(account.id, address, body.note, account.vaultRegistration.keyId);
			const alias = await services.aliases.update(account.id, address, {
				...(typeof body.enabled === "boolean" && { enabled: body.enabled }),
				...(note !== undefined && { note }),
			});

			if (!alias) {
				return context.json({ error: "Alias not found" }, 404);
			}

			return context.json(await state(account.id), 200, noStore);
		} catch (error) {
			return failure(context, error);
		}
	});

	app.delete("/api/v1/aliases/:address", async (context) => {
		const { account, response } = await owner(context, true);

		if (response) {
			return response;
		}

		const address = decodeURIComponent(context.params.address ?? "")
			.trim()
			.toLowerCase();
		const alias = await services.aliases.find(account.id, address);

		if (!alias) {
			return context.json({ error: "Alias not found" }, 404);
		}

		if (alias.createdBy !== "user") {
			return context.json({ error: "Your administrator manages this alias" }, 400);
		}

		await services.aliases.remove(account.id, address);
		return context.json(await state(account.id), 200, noStore);
	});
}
