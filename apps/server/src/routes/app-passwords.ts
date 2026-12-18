import type { Web } from "@rabbit-company/web";
import { AppPasswordLimitError, type AppPasswordRepository } from "../database/app-password-repository.ts";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface AppPasswordServices {
	appPasswords: AppPasswordRepository;
	vaultKeys: VaultKeyRepository;
}

export function registerAppPasswordRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & AppPasswordServices): void {
	app.get("/api/v1/app-passwords", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ appPasswords: await services.appPasswords.list(account.id) }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/app-passwords", async (context) => {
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

		if ((await services.vaultKeys.mode(account.id)) !== "standard") {
			return context.json(
				{
					error: "Other mail apps can only be used with a standard mailbox",
				},
				409,
			);
		}

		const body = exactRecord(await requestBody(context), ["label"]);

		if (!body || typeof body.label !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const appPassword = await services.appPasswords.create(account.id, body.label);
			return context.json({ appPassword }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof AppPasswordLimitError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.delete("/api/v1/app-passwords/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return (await services.appPasswords.delete(account.id, context.params.id ?? ""))
			? new Response(null, { status: 204 })
			: context.json({ error: "App password not found" }, 404);
	});
}
