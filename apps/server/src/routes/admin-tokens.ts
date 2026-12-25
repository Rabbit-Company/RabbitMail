import type { Context, Web } from "@rabbit-company/web";
import { AdminTokenLimitError, AdminTokenNameError, MAX_ADMIN_TOKENS } from "../database/admin-token-repository.ts";
import { ADMIN_TOKEN_AREAS, ADMIN_TOKEN_EXPIRY_DAYS, AdminTokenInputError, MAX_ALLOWED_ADDRESSES, type AdminTokenService } from "../services/admin-tokens.ts";
import type { AdminAuthorization } from "./admin.ts";
import { exactRecord, requestBody } from "./auth.ts";

type IdentityFailure = { status: 401 | 429; error: string; twoFactorRequired?: boolean };

export interface AdminTokenRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	tokens: AdminTokenService;
	confirmIdentity(administratorId: string, password: string, code: unknown): Promise<IdentityFailure | null>;
}

const NO_STORE = { "Cache-Control": "no-store" };
const REQUIRED = ["name", "scopes", "expiresInDays", "allowedAddresses", "password"] as const;

function consoleOnly(context: Context, authorization: AdminAuthorization): Response | null {
	return authorization.token ? context.json({ error: "API tokens can only be managed in the console" }, 403) : null;
}

export function registerAdminTokenRoutes(app: Web, services: AdminTokenRouteServices): void {
	app.get("/api/v1/admin/api-tokens", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		const refused = consoleOnly(context, authorization);

		if (refused) {
			return refused;
		}

		return context.json(
			{
				tokens: await services.tokens.list(authorization.administrator.id),
				areas: ADMIN_TOKEN_AREAS,
				expiryDays: ADMIN_TOKEN_EXPIRY_DAYS,
				maxTokens: MAX_ADMIN_TOKENS,
				maxAllowedAddresses: MAX_ALLOWED_ADDRESSES,
			},
			200,
			NO_STORE,
		);
	});

	app.post("/api/v1/admin/api-tokens", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const refused = consoleOnly(context, authorization);

		if (refused) {
			return refused;
		}

		const value = await requestBody(context);
		const body = exactRecord(value, REQUIRED) ?? exactRecord(value, [...REQUIRED, "code"]);

		if (!body || typeof body.password !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const failure = await services.confirmIdentity(authorization.administrator.id, body.password, body.code);

		if (failure) {
			return context.json({ error: failure.error, ...(failure.twoFactorRequired && { twoFactorRequired: true }) }, failure.status);
		}

		try {
			const created = await services.tokens.create(authorization.administrator.id, {
				name: body.name,
				scopes: body.scopes,
				expiresInDays: body.expiresInDays,
				allowedAddresses: body.allowedAddresses,
			});
			return context.json(created, 201, NO_STORE);
		} catch (error) {
			if (error instanceof AdminTokenInputError) {
				return context.json({ error: error.message }, 400);
			}

			if (error instanceof AdminTokenLimitError || error instanceof AdminTokenNameError) {
				return context.json({ error: error.message }, 409);
			}

			throw error;
		}
	});

	app.delete("/api/v1/admin/api-tokens/:id", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		const refused = consoleOnly(context, authorization);

		if (refused) {
			return refused;
		}

		const token = await services.tokens.revoke(authorization.administrator.id, context.params.id ?? "");

		if (!token) {
			return context.json({ error: "API token not found" }, 404);
		}

		return context.json({ token }, 200, NO_STORE);
	});
}
