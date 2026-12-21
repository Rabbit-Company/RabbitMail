import type { Web } from "@rabbit-company/web";
import { UnsubscribeError, type OneClickSender } from "../mail/unsubscribe.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface UnsubscribeServices {
	unsubscriber: OneClickSender;
}

const WINDOW_MS = 60 * 60 * 1000;
const PER_WINDOW = 60;

export function registerUnsubscribeRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & UnsubscribeServices): void {
	const recent = new Map<string, number[]>();

	app.post("/api/v1/unsubscribe", async (context) => {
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

		if (!body || typeof body.url !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const now = Date.now();
		const used = (recent.get(account.id) ?? []).filter((at) => now - at < WINDOW_MS);

		if (used.length >= PER_WINDOW) {
			return context.json({ error: "Too many unsubscribe requests. Try again later." }, 429);
		}

		recent.set(account.id, [...used, now]);

		try {
			await services.unsubscriber.send(body.url);
			return new Response(null, { status: 204 });
		} catch (error) {
			return context.json({ error: error instanceof UnsubscribeError ? error.message : "The unsubscribe request failed" }, 502);
		}
	});
}
