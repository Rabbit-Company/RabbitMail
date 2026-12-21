import type { Context, Web } from "@rabbit-company/web";
import { PUSH_PLATFORMS, type PushKeyRepository, type PushPlatform, type PushSubscriptionRepository } from "../database/push-repository.ts";
import { sessionTokenHash } from "../database/session-repository.ts";
import type { PushNotifier } from "../services/push-notifier.ts";
import { validPushEndpoint, validPushKey } from "../services/web-push.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, sessionToken, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface PushServices {
	pushKeys: PushKeyRepository;
	pushSubscriptions: PushSubscriptionRepository;
	pushNotifier: PushNotifier;
}

const NO_STORE = { "Cache-Control": "no-store" };

export function registerPushRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & PushServices): void {
	async function guarded(context: Context, json: boolean) {
		if (!originAllowed(context, config)) {
			return { error: context.json({ error: "Origin is not allowed" }, 403) };
		}

		if (json && !jsonRequest(context)) {
			return { error: context.json({ error: "Content-Type must be application/json" }, 415) };
		}

		const account = await currentAccount(context, services);
		const token = sessionToken(context.req);

		if (!account || !token) {
			return { error: context.json({ error: "Authentication required" }, 401) };
		}

		return { account, token };
	}

	async function endpointBody(context: Context): Promise<string | null> {
		const endpoint = exactRecord(await requestBody(context), ["endpoint"])?.endpoint;
		return typeof endpoint === "string" && validPushEndpoint(endpoint) ? endpoint : null;
	}

	app.get("/api/v1/push", async (context) => {
		const guard = await guarded(context, false);

		if ("error" in guard) {
			return guard.error;
		}

		return context.json({ publicKey: await services.pushKeys.publicKey() }, 200, NO_STORE);
	});

	app.put("/api/v1/push/subscription", async (context) => {
		const guard = await guarded(context, true);

		if ("error" in guard) {
			return guard.error;
		}

		const body = exactRecord(await requestBody(context), ["endpoint", "p256dh", "auth", "platform", "preview"]);
		const { endpoint, p256dh, auth, platform, preview } = body ?? {};

		if (
			typeof endpoint !== "string" ||
			!validPushEndpoint(endpoint) ||
			typeof p256dh !== "string" ||
			typeof auth !== "string" ||
			!validPushKey(p256dh, auth) ||
			!PUSH_PLATFORMS.includes(platform as PushPlatform) ||
			typeof preview !== "boolean"
		) {
			return context.json({ error: "Push subscription is invalid" }, 400);
		}

		await services.pushSubscriptions.save(guard.account.id, await sessionTokenHash(guard.token), {
			endpoint,
			p256dh,
			auth,
			platform: platform as PushPlatform,
			preview,
		});
		return context.json({ saved: true }, 200, NO_STORE);
	});

	app.delete("/api/v1/push/subscription", async (context) => {
		const guard = await guarded(context, true);

		if ("error" in guard) {
			return guard.error;
		}

		const endpoint = await endpointBody(context);

		if (!endpoint) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		return context.json({ removed: await services.pushSubscriptions.remove(guard.account.id, endpoint) }, 200, NO_STORE);
	});

	app.post("/api/v1/push/test", async (context) => {
		const guard = await guarded(context, true);

		if ("error" in guard) {
			return guard.error;
		}

		const endpoint = await endpointBody(context);

		if (!endpoint) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const outcome = await services.pushNotifier.test(guard.account.id, guard.account.email, endpoint);

		if (outcome === null || outcome === "gone") {
			return context.json({ error: "Notifications are not turned on for this device" }, 404, NO_STORE);
		}

		return outcome === "sent"
			? context.json({ sent: true }, 200, NO_STORE)
			: context.json({ error: "The push service did not accept the notification" }, 502, NO_STORE);
	});
}
