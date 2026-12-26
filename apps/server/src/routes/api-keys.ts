import type { Web } from "@rabbit-company/web";
import { API_KEY_EXPIRY_DAYS, API_KEY_SCOPES, ApiKeyLimitError, apiKeyScopes, type ApiKeyRepository } from "../database/api-key-repository.ts";
import { currentAccount, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface ApiKeyServices {
	apiKeys: ApiKeyRepository;
}

const BODY_KEYS = ["label", "scopes", "expiresInDays", "allowedAddresses"];

export function registerApiKeyRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & ApiKeyServices): void {
	app.get("/api/v1/api-keys", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ apiKeys: await services.apiKeys.list(account.id) }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/api-keys", async (context) => {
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

		const raw = await requestBody(context);
		const body = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
		const known = body !== null && Object.keys(body).every((key) => BODY_KEYS.includes(key));
		const scopes = body?.scopes === undefined ? (["send"] as const) : apiKeyScopes(body.scopes);

		if (!body || !known || typeof body.label !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (!scopes) {
			return context.json({ error: `Scopes must be one or more of ${API_KEY_SCOPES.join(", ")}` }, 400);
		}

		if (body.expiresInDays !== undefined && body.expiresInDays !== null && typeof body.expiresInDays !== "number") {
			return context.json({ error: `Choose an expiry of ${API_KEY_EXPIRY_DAYS.join(", ")} days or never` }, 400);
		}

		try {
			const apiKey = await services.apiKeys.create(account.id, body.label, scopes, {
				...(body.expiresInDays !== undefined && { expiresInDays: body.expiresInDays as number | null }),
				allowedAddresses: body.allowedAddresses,
			});
			return context.json({ apiKey }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof ApiKeyLimitError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.delete("/api/v1/api-keys/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return (await services.apiKeys.delete(account.id, context.params.id ?? ""))
			? new Response(null, { status: 204 })
			: context.json({ error: "API key not found" }, 404);
	});
}
