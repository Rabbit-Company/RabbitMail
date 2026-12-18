import type { Web } from "@rabbit-company/web";
import type { SenderIcon } from "../mail/sender-icons.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface SenderIconLookup {
	icons(addresses: string[], include: { bimi: boolean; gravatar: boolean }): Promise<SenderIcon[]>;
}

export interface SenderIconServices {
	senderIcons: SenderIconLookup;
	senderIconsEnabled?: () => boolean;
}

const MAX_SENDERS = 50;

export function registerSenderIconRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & SenderIconServices): void {
	app.post("/api/v1/sender-icons", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		if (!(await currentAccount(context, services))) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const body = exactRecord(await requestBody(context), ["senders", "bimi", "gravatar"]);

		if (
			!body ||
			!Array.isArray(body.senders) ||
			body.senders.length > MAX_SENDERS ||
			!body.senders.every((sender) => typeof sender === "string" && sender.length <= 320) ||
			typeof body.bimi !== "boolean" ||
			typeof body.gravatar !== "boolean"
		) {
			return context.json({ error: `Send up to ${MAX_SENDERS} sender addresses with bimi and gravatar choices` }, 400);
		}

		const senders = [...new Set(body.senders as string[])];
		const wanted = (services.senderIconsEnabled?.() ?? true) && (body.bimi || body.gravatar);
		const icons = wanted ? await services.senderIcons.icons(senders, { bimi: body.bimi, gravatar: body.gravatar }) : [];
		return context.json({ icons }, 200, { "Cache-Control": "private, no-store" });
	});
}
