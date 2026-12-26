import type { Context, Web } from "@rabbit-company/web";
import { MAX_WEBHOOKS, WebhookLimitError, webhookEvents } from "../database/webhook-repository.ts";
import { ADMIN_WEBHOOK_EVENTS, ADMIN_WEBHOOK_OWNER, type AdminWebhooks } from "../services/server-alerts.ts";
import { WebhookError } from "../services/webhooks.ts";
import type { AdminAuthorization } from "./admin.ts";
import { exactRecord, requestBody } from "./auth.ts";

export interface AdminWebhookRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	webhooks: AdminWebhooks;
}

const NO_STORE = { "Cache-Control": "no-store" };

export function registerAdminWebhookRoutes(app: Web, services: AdminWebhookRouteServices): void {
	app.get("/api/v1/admin/webhooks", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(
			{ webhooks: await services.webhooks.list(ADMIN_WEBHOOK_OWNER), events: ADMIN_WEBHOOK_EVENTS, maxWebhooks: MAX_WEBHOOKS },
			200,
			NO_STORE,
		);
	});

	app.post("/api/v1/admin/webhooks", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["url", "events"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const events = webhookEvents(body.events, ADMIN_WEBHOOK_EVENTS);

		if (!events) {
			return context.json({ error: `Events must be one or more of ${ADMIN_WEBHOOK_EVENTS.join(", ")}` }, 400);
		}

		try {
			const webhook = await services.webhooks.create(ADMIN_WEBHOOK_OWNER, body.url, events);
			return context.json({ webhook }, 201, NO_STORE);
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

	app.post("/api/v1/admin/webhooks/:id/test", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		const result = await services.webhooks.test(ADMIN_WEBHOOK_OWNER, context.params.id ?? "");
		return result ? context.json(result, 200, NO_STORE) : context.json({ error: "Webhook not found" }, 404);
	});

	app.delete("/api/v1/admin/webhooks/:id", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		return (await services.webhooks.delete(ADMIN_WEBHOOK_OWNER, context.params.id ?? ""))
			? new Response(null, { status: 204 })
			: context.json({ error: "Webhook not found" }, 404);
	});
}
