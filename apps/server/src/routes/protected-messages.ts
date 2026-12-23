import type { Context, Web } from "@rabbit-company/web";
import { parseProtectedEnvelope, PROTECTED_ENVELOPE_MAX_BYTES } from "@rabbitmail/protocol";
import type { NativeMailSubmitter } from "../services/outbound-mail.ts";
import {
	PROTECTED_DEFAULT_DAYS,
	PROTECTED_MAX_DAYS,
	PROTECTED_MAX_RECIPIENTS,
	ProtectedMessageError,
	type ProtectedMessages,
} from "../services/protected-messages.ts";
import {
	BODY_TOO_LARGE,
	currentAccount,
	jsonRequest,
	limitedRequestBody,
	originAllowed,
	requestBody,
	type AuthRouteConfig,
	type AuthServices,
} from "./auth.ts";

export interface ProtectedMessageServices {
	protectedMessages: ProtectedMessages;
	outboundMail: NativeMailSubmitter;
}

export const PROTECTED_CREATE_PATH = "/api/v1/protected-messages";
export const PROTECTED_REQUEST_BYTES = Math.ceil((PROTECTED_ENVELOPE_MAX_BYTES * 4) / 3) + 64 * 1024;

const noStore = { "Cache-Control": "no-store" };
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const ADDRESS_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/u;

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function failure(context: Context, error: unknown) {
	if (error instanceof ProtectedMessageError) {
		return context.json({ error: error.message }, error.status, noStore);
	}

	throw error;
}

function recipients(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > PROTECTED_MAX_RECIPIENTS) {
		return null;
	}

	const result = new Set<string>();

	for (const entry of value) {
		if (typeof entry !== "string" || entry.length > 320) {
			return null;
		}

		const address = entry.trim().toLowerCase();

		if (!ADDRESS_PATTERN.test(address)) {
			return null;
		}

		result.add(address);
	}

	return [...result];
}

export function registerProtectedMessageRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & ProtectedMessageServices): void {
	app.post(PROTECTED_CREATE_PATH, async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const raw = await limitedRequestBody(context, PROTECTED_REQUEST_BYTES);

		if (raw === BODY_TOO_LARGE) {
			return context.json({ error: "The message and its attachments are too large to password protect" }, 413);
		}

		const body = record(raw);
		const to = recipients(body?.to);
		const hint = typeof body?.hint === "string" ? body.hint.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim() : body?.hint === undefined ? "" : null;
		const days = body?.expiresInDays === undefined ? PROTECTED_DEFAULT_DAYS : body.expiresInDays;
		const from = typeof body?.from === "string" && body.from.trim() ? body.from.trim().toLowerCase() : undefined;

		if (
			!body ||
			!to ||
			hint === null ||
			hint.length > 200 ||
			typeof days !== "number" ||
			!Number.isInteger(days) ||
			days < 1 ||
			days > PROTECTED_MAX_DAYS ||
			typeof body.secret !== "string" ||
			!TOKEN_PATTERN.test(body.secret) ||
			typeof body.access !== "string" ||
			!TOKEN_PATTERN.test(body.access) ||
			(body.from !== undefined && typeof body.from !== "string")
		) {
			return context.json({ error: "The password-protected message is invalid" }, 400);
		}

		let envelope;

		try {
			envelope = parseProtectedEnvelope(body.envelope);
		} catch {
			return context.json({ error: "The encrypted message is invalid" }, 400);
		}

		if (!(await services.outboundMail.senderFor(owner.id, from))) {
			return context.json({ error: from ? "You cannot send from this address" : "Sending mail is not available for this account" }, 403);
		}

		try {
			const result = await services.protectedMessages.create(owner, {
				...(from && { from }),
				recipients: to,
				hint,
				expiresInDays: days,
				envelope,
				access: body.access,
				secret: body.secret,
			});
			return context.json(result, 201, noStore);
		} catch (error) {
			return failure(context, error);
		}
	});

	app.get(PROTECTED_CREATE_PATH, async (context) => {
		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ messages: await services.protectedMessages.list(owner.id) }, 200, noStore);
	});

	app.delete(`${PROTECTED_CREATE_PATH}/:id`, async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const id = context.params.id ?? "";

		if (!(await services.protectedMessages.revoke(owner.id, id))) {
			return context.json({ error: "The message does not exist" }, 404);
		}

		return context.json({ messages: await services.protectedMessages.list(owner.id) }, 200, noStore);
	});

	app.get("/api/v1/protected/:link", async (context) => {
		const message = await services.protectedMessages.describe(context.params.link ?? "");
		return message ? context.json(message, 200, noStore) : context.json({ error: "This message does not exist or has expired" }, 404, noStore);
	});

	const unlock = async (context: Context): Promise<{ access: string; body: Record<string, unknown> } | Response> => {
		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const body = record(await requestBody(context));

		if (!body || typeof body.access !== "string" || !TOKEN_PATTERN.test(body.access)) {
			return context.json({ error: "The request is invalid" }, 400);
		}

		return { access: body.access, body };
	};

	app.post("/api/v1/protected/:link/open", async (context) => {
		const request = await unlock(context);

		if (request instanceof Response) {
			return request;
		}

		try {
			return context.json({ envelope: await services.protectedMessages.open(context.params.link ?? "", request.access) }, 200, noStore);
		} catch (error) {
			return failure(context, error);
		}
	});

	app.post("/api/v1/protected/:link/reply", async (context) => {
		const request = await unlock(context);

		if (request instanceof Response) {
			return request;
		}

		const { text } = request.body;

		if (typeof text !== "string") {
			return context.json({ error: "The reply is invalid" }, 400);
		}

		try {
			return context.json(await services.protectedMessages.reply(context.params.link ?? "", request.access, text), 202, noStore);
		} catch (error) {
			return failure(context, error);
		}
	});
}
