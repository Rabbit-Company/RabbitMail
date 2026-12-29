import type { Web } from "@rabbit-company/web";
import type { ApiKeyRepository } from "../database/api-key-repository.ts";
import { SuppressionLimitError, type SuppressionRepository } from "../database/suppression-repository.ts";
import { recipientAddress } from "../mail/types.ts";
import type { DeliveryTracking } from "../services/delivery-tracking.ts";
import { keyOrSession } from "./api-access.ts";
import { exactRecord, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface SuppressionServices {
	suppressions: SuppressionRepository;
	deliveryTracking?: DeliveryTracking;
	apiKeys?: ApiKeyRepository;
}

const NO_STORE = { "Cache-Control": "no-store" };

function wholeNumber(value: string | null, fallback: number): number | null {
	if (value === null || value === "") {
		return fallback;
	}

	return /^\d{1,9}$/u.test(value) ? Number(value) : null;
}

export function registerSuppressionRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & SuppressionServices): void {
	app.get("/api/v1/suppressions", async (context) => {
		const { account, response } = await keyOrSession(context, config, services, "send", { mutation: false });

		if (response) {
			return response;
		}

		const query = new URL(context.req.url).searchParams;
		const limit = wholeNumber(query.get("limit"), 100);
		const offset = wholeNumber(query.get("offset"), 0);
		const search = query.get("search") ?? "";

		if (limit === null || limit < 1 || limit > 500 || offset === null || search.length > 320) {
			return context.json({ error: "limit must be 1 to 500, offset a whole number and search at most 320 characters" }, 400, NO_STORE);
		}

		return context.json(await services.suppressions.list(account.id, { search, limit, offset }), 200, NO_STORE);
	});

	app.post("/api/v1/suppressions", async (context) => {
		const { account, response } = await keyOrSession(context, config, services, "send", { mutation: true });

		if (response) {
			return response;
		}

		const body = exactRecord(await requestBody(context), ["email"]);
		const email = body ? recipientAddress(body.email) : null;

		if (!email) {
			return context.json({ error: "Send the address to suppress as email" }, 400, NO_STORE);
		}

		try {
			const added = await services.suppressions.add(account.id, email, "manual", null);
			const [suppression] = await services.suppressions.among(account.id, [email]);
			return context.json({ suppression }, added ? 201 : 200, NO_STORE);
		} catch (error) {
			if (error instanceof SuppressionLimitError) {
				return context.json({ error: error.message }, 409, NO_STORE);
			}

			throw error;
		}
	});

	app.delete("/api/v1/suppressions/:email", async (context) => {
		const { account, response } = await keyOrSession(context, config, services, "send", { mutation: true });

		if (response) {
			return response;
		}

		let email: string;

		try {
			email = decodeURIComponent(context.params.email ?? "");
		} catch {
			email = "";
		}

		return email.length > 0 && email.length <= 320 && (await services.suppressions.remove(account.id, email))
			? new Response(null, { status: 204 })
			: context.json({ error: "This address is not on the suppression list" }, 404, NO_STORE);
	});

	app.get("/api/v1/reputation", async (context) => {
		const { account, response } = await keyOrSession(context, config, services, "send", { mutation: false });

		if (response) {
			return response;
		}

		if (!services.deliveryTracking) {
			return context.json({ error: "Delivery tracking is unavailable on this server" }, 503, NO_STORE);
		}

		return context.json(await services.deliveryTracking.reputation(account.id), 200, NO_STORE);
	});
}
