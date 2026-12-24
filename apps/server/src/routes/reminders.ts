import type { Context, Web } from "@rabbit-company/web";
import type { Account } from "../database/account-repository.ts";
import { ReminderError, type ReminderService } from "../services/reminders.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface ReminderServices {
	reminders?: ReminderService;
}

const RECORD_ID = /^[a-zA-Z0-9_-]{43}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const MAX_IDS = 500;
const NO_STORE = { "Cache-Control": "no-store" };

function recordIds(value: unknown): string[] | null {
	return Array.isArray(value) && value.length >= 1 && value.length <= MAX_IDS && value.every((id) => typeof id === "string" && RECORD_ID.test(id))
		? [...new Set(value as string[])]
		: null;
}

function time(value: unknown): Date | null {
	if (typeof value !== "string" || value.length > 40) {
		return null;
	}

	const date = new Date(value);
	return Number.isFinite(date.valueOf()) ? date : null;
}

export function registerReminderRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & ReminderServices): void {
	const reminders = services.reminders;

	if (!reminders) {
		return;
	}

	const authorized = async (context: Context, mutation: boolean): Promise<Account | Response> => {
		if (mutation && !originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (mutation && context.req.method !== "DELETE" && !jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const account = await currentAccount(context, services);
		return account ?? context.json({ error: "Authentication required" }, 401);
	};

	const run = async (context: Context, task: () => Promise<Response>): Promise<Response> => {
		try {
			return await task();
		} catch (error) {
			if (error instanceof ReminderError) {
				return context.json({ error: error.message }, error.status, NO_STORE);
			}

			throw error;
		}
	};

	app.get("/api/v1/mailbox/reminders", async (context) => {
		const account = await authorized(context, false);

		if (account instanceof Response) {
			return account;
		}

		return context.json(await reminders.overview(account.id), 200, NO_STORE);
	});

	app.post("/api/v1/mailbox/snooze", async (context) => {
		const account = await authorized(context, true);

		if (account instanceof Response) {
			return account;
		}

		const body = exactRecord(await requestBody(context), ["ids", "until"]);
		const ids = body ? recordIds(body.ids) : null;
		const until = body ? time(body.until) : null;

		if (!ids || !until) {
			return context.json({ error: "Send the message ids and the time they come back" }, 400, NO_STORE);
		}

		return run(context, async () => {
			await reminders.snooze(account.id, ids, until);
			return context.json(await reminders.overview(account.id), 200, NO_STORE);
		});
	});

	app.post("/api/v1/mailbox/unsnooze", async (context) => {
		const account = await authorized(context, true);

		if (account instanceof Response) {
			return account;
		}

		const body = exactRecord(await requestBody(context), ["ids"]);
		const ids = body ? recordIds(body.ids) : null;

		if (!ids) {
			return context.json({ error: "Send the message ids" }, 400, NO_STORE);
		}

		await reminders.unsnooze(account.id, ids);
		return context.json(await reminders.overview(account.id), 200, NO_STORE);
	});

	app.post("/api/v1/mailbox/follow-ups", async (context) => {
		const account = await authorized(context, true);

		if (account instanceof Response) {
			return account;
		}

		const body = exactRecord(await requestBody(context), ["messageId", "remindAt"]);
		const remindAt = body ? time(body.remindAt) : null;

		if (!body || typeof body.messageId !== "string" || body.messageId.length > 1000 || !remindAt) {
			return context.json({ error: "Send the Message-ID and the time to remind you" }, 400, NO_STORE);
		}

		const messageId = body.messageId;
		return run(context, async () => {
			await reminders.followUp(account.id, messageId, remindAt);
			return context.json(await reminders.overview(account.id), 200, NO_STORE);
		});
	});

	app.delete("/api/v1/mailbox/follow-ups/:hash", async (context) => {
		const account = await authorized(context, true);

		if (account instanceof Response) {
			return account;
		}

		const hash = context.params.hash ?? "";

		if (!HASH.test(hash)) {
			return context.json({ error: "The reminder is not valid" }, 400, NO_STORE);
		}

		await reminders.cancelFollowUp(account.id, hash);
		return context.json(await reminders.overview(account.id), 200, NO_STORE);
	});
}
