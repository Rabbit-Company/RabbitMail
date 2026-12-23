import type { Context, Web } from "@rabbit-company/web";
import { SmtpRelayError } from "@rabbitmail/smtp";
import { parseRelayInput, RelaySettingsError, type OutboundRelay, type RelayInput } from "../services/outbound-relay.ts";
import type { AdminAuthorization } from "./admin.ts";
import { exactRecord, requestBody } from "./auth.ts";

export interface RelayRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	relay: OutboundRelay;
	outboundMailAvailable: boolean;
}

const FIELDS = ["enabled", "host", "port", "security", "username", "password", "relayForwarded"] as const;

async function input(context: Context): Promise<RelayInput | Response> {
	const body = exactRecord(await requestBody(context), FIELDS);

	if (!body) {
		return context.json({ error: "Request body is invalid" }, 400);
	}

	try {
		return parseRelayInput(body);
	} catch (error) {
		if (error instanceof RelaySettingsError) {
			return context.json({ error: error.message }, 400);
		}

		throw error;
	}
}

export function registerRelayRoutes(app: Web, services: RelayRouteServices): void {
	app.get("/api/v1/admin/relay", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json({ relay: await services.relay.view(), outboundAvailable: services.outboundMailAvailable }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/admin/relay", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const parsed = await input(context);

		if (parsed instanceof Response) {
			return parsed;
		}

		if (parsed.enabled && !services.outboundMailAvailable) {
			return context.json({ error: "Outgoing mail is turned off on this server" }, 409);
		}

		try {
			return context.json({ relay: await services.relay.update(parsed), outboundAvailable: services.outboundMailAvailable });
		} catch (error) {
			if (error instanceof RelaySettingsError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.post("/api/v1/admin/relay/test", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const parsed = await input(context);

		if (parsed instanceof Response) {
			return parsed;
		}

		try {
			return context.json({ detail: await services.relay.test(parsed) }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof RelaySettingsError) {
				return context.json({ error: error.message }, 400);
			}

			if (error instanceof SmtpRelayError) {
				return context.json({ error: error.message }, 422);
			}

			throw error;
		}
	});
}
