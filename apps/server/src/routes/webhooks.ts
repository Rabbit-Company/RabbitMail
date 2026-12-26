import type { Web } from "@rabbit-company/web";
import { WebhookLimitError, webhookEvents } from "../database/webhook-repository.ts";
import { WebhookError, type WebhookService } from "../services/webhooks.ts";
import type { ApiKeyRepository } from "../database/api-key-repository.ts";
import { keyOrSession } from "./api-access.ts";
import { exactRecord, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface WebhookServices {
	webhooks: WebhookService;
	apiKeys?: ApiKeyRepository;
}

export function registerWebhookRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & WebhookServices): void {
	app.get("/api/v1/webhooks", async (context) => {
		const { account, response } = await keyOrSession(context, config, services, "webhooks", { mutation: false });

		if (response) {
			return response;
		}

		return context.json({ webhooks: await services.webhooks.list(account.id) }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/webhooks", async (context) => {
		const { account, response } = await keyOrSession(context, config, services, "webhooks", { mutation: true });

		if (response) {
			return response;
		}

		const raw = await requestBody(context);
		const body = exactRecord(raw, ["url", "events"]) ?? exactRecord(raw, ["url"]);
		const events = body?.events === undefined ? (["delivery"] as const) : webhookEvents(body.events);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (!events) {
			return context.json({ error: "Events must be delivery, received or both" }, 400);
		}

		try {
			const webhook = await services.webhooks.create(account.id, body.url, [...events]);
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
		const { account, response } = await keyOrSession(context, config, services, "webhooks", { mutation: true, json: false });

		if (response) {
			return response;
		}

		const result = await services.webhooks.test(account.id, context.params.id ?? "");
		return result ? context.json(result, 200, { "Cache-Control": "no-store" }) : context.json({ error: "Webhook not found" }, 404);
	});

	app.delete("/api/v1/webhooks/:id", async (context) => {
		const { account, response } = await keyOrSession(context, config, services, "webhooks", { mutation: true });

		if (response) {
			return response;
		}

		return (await services.webhooks.delete(account.id, context.params.id ?? ""))
			? new Response(null, { status: 204 })
			: context.json({ error: "Webhook not found" }, 404);
	});
}
