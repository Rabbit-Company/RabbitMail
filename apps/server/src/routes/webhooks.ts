import type { Web } from "@rabbit-company/web";
import { WebhookLimitError } from "../database/webhook-repository.ts";
import { WebhookError, type WebhookService } from "../services/webhooks.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface WebhookServices {
	webhooks: WebhookService;
}

export function registerWebhookRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & WebhookServices): void {
	app.get("/api/v1/webhooks", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ webhooks: await services.webhooks.list(account.id) }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/webhooks", async (context) => {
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

		const body = exactRecord(await requestBody(context), ["url"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const webhook = await services.webhooks.create(account.id, body.url);
			return context.json({ webhook }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof WebhookLimitError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof WebhookError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.post("/api/v1/webhooks/:id/test", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const result = await services.webhooks.test(account.id, context.params.id ?? "");
		return result ? context.json(result, 200, { "Cache-Control": "no-store" }) : context.json({ error: "Webhook not found" }, 404);
	});

	app.delete("/api/v1/webhooks/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return (await services.webhooks.delete(account.id, context.params.id ?? ""))
			? new Response(null, { status: 204 })
			: context.json({ error: "Webhook not found" }, 404);
	});
}
