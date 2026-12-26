import type { Context } from "@rabbit-company/web";
import { getClientIp } from "@rabbit-company/web-middleware/ip-extract";
import type { Account, AccountRepository } from "../database/account-repository.ts";
import type { ApiKeyIdentity, ApiKeyRepository, ApiKeyScope } from "../database/api-key-repository.ts";
import { currentAccount, jsonRequest, originAllowed, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface ApiKeyAccess {
	identity: ApiKeyIdentity;
	account: Account;
}

export type ApiKeyFailure = "missing" | "invalid" | "expired" | "address" | "scope";

export interface ApiKeyCheckServices {
	apiKeys: ApiKeyRepository;
	accounts: Pick<AccountRepository, "findById">;
}

const SCOPE_REFUSALS: Record<ApiKeyScope, string> = {
	send: "This API key cannot send mail",
	aliases: "This API key cannot manage aliases",
	"mail:read": "This API key cannot read mail",
	"mail:write": "This API key cannot change mail",
	webhooks: "This API key cannot manage webhooks",
};

export const API_KEY_CHALLENGE = { "WWW-Authenticate": 'Bearer realm="RabbitMail"' };

export function bearerSecret(context: Context): string {
	return /^Bearer\s+(\S+)$/iu.exec(context.req.headers.get("authorization") ?? "")?.[1] ?? "";
}

export async function apiKeyAccess(services: ApiKeyCheckServices, context: Context, scope: ApiKeyScope): Promise<ApiKeyAccess | ApiKeyFailure> {
	const secret = bearerSecret(context);

	if (!secret) {
		return "missing";
	}

	const check = await services.apiKeys.authenticate(secret, scope, getClientIp(context) ?? "");

	if (check.status !== "ok") {
		return check.status;
	}

	const account = await services.accounts.findById(check.identity.accountId);
	return account ? { identity: check.identity, account } : "invalid";
}

export function apiKeyRefusal(failure: ApiKeyFailure, scope: ApiKeyScope): { status: 401 | 403; error: string } {
	switch (failure) {
		case "missing":
			return { status: 401, error: "Send an API key as Authorization: Bearer rmk_..." };
		case "invalid":
			return { status: 401, error: "API key is invalid" };
		case "expired":
			return { status: 401, error: "This API key has expired" };
		case "address":
			return { status: 403, error: "This API key cannot be used from this address" };
		case "scope":
			return { status: 403, error: SCOPE_REFUSALS[scope] };
	}
}

export async function apiKeyOrResponse(services: ApiKeyCheckServices, context: Context, scope: ApiKeyScope): Promise<ApiKeyAccess | Response> {
	const access = await apiKeyAccess(services, context, scope);

	if (typeof access !== "string") {
		return access;
	}

	const refusal = apiKeyRefusal(access, scope);
	return context.json({ error: refusal.error }, refusal.status, { "Cache-Control": "no-store", ...(refusal.status === 401 && API_KEY_CHALLENGE) });
}

export async function keyOrSession(
	context: Context,
	config: AuthRouteConfig,
	services: AuthServices & { apiKeys?: ApiKeyRepository },
	scope: ApiKeyScope,
	options: { mutation: boolean; json?: boolean },
): Promise<{ account: Account; response?: undefined } | { account?: undefined; response: Response }> {
	const apiKey = bearerSecret(context).startsWith("rmk_");

	if (options.mutation && !apiKey && !originAllowed(context, config)) {
		return { response: context.json({ error: "Origin is not allowed" }, 403) };
	}

	if (options.mutation && options.json !== false && context.req.method !== "DELETE" && !jsonRequest(context)) {
		return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
	}

	if (apiKey) {
		if (!services.apiKeys) {
			return { response: context.json({ error: "API key is invalid" }, 401, { "Cache-Control": "no-store", ...API_KEY_CHALLENGE }) };
		}

		const access = await apiKeyOrResponse({ apiKeys: services.apiKeys, accounts: services.accounts }, context, scope);
		return access instanceof Response ? { response: access } : { account: access.account };
	}

	const account = await currentAccount(context, services);
	return account ? { account } : { response: context.json({ error: "Authentication required" }, 401) };
}
