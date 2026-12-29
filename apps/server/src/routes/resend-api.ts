import type { Context, Web } from "@rabbit-company/web";
import type { Account } from "../database/account-repository.ts";
import { sha256Hex, type ApiKeyIdentity } from "../database/api-key-repository.ts";
import type { TrackedMessage } from "../database/delivery-tracking-repository.ts";
import { DEFAULT_MAX_MESSAGE_BYTES, MessageTooLargeError, maxSendRequestBytes, type OutgoingMailMessage } from "../mail/types.ts";
import { ScheduleError, type ScheduledMessageSummary } from "../services/scheduled-mail.ts";
import { BODY_TOO_LARGE, jsonRequest, limitedRequestBody, requestBody } from "./auth.ts";
import { apiKeyAccess, apiKeyRefusal } from "./api-access.ts";
import { deliverApiMessage, ISO_8601, MESSAGE_ID, NO_STORE, parseApiMessage, RequestError, validIdempotencyKey, type SendApiServices } from "./send-api.ts";

export const RESEND_PREFIX = "/api/resend";

const MAX_BATCH = 100;
const UNSUPPORTED = ["template", "topic_id"];
const TAG = /^[A-Za-z0-9_-]{1,256}$/u;
const RELATIVE_TIME = /^in\s+(\d{1,6}|an?)\s+(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)$/iu;
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

type ResendResult = { status: number; body: unknown };
type Access = { identity: ApiKeyIdentity; account: Account };
type Parsed = { message: OutgoingMailMessage; sendAt?: Date };

const ERROR_NAMES: Record<number, string> = {
	400: "validation_error",
	401: "validation_error",
	403: "validation_error",
	404: "not_found",
	405: "method_not_allowed",
	409: "validation_error",
	413: "validation_error",
	422: "validation_error",
	429: "rate_limit_exceeded",
	503: "service_unavailable",
};

export function resendError(status: number, message: string, name = ERROR_NAMES[status] ?? "application_error"): ResendResult {
	return { status, body: { statusCode: status, name, message } };
}

function reply(context: Context, result: ResendResult): Response {
	return context.json(result.body, result.status as 200, NO_STORE);
}

export function resendNotFound(): Response {
	return Response.json(resendError(404, "The requested endpoint does not exist.").body, { status: 404, headers: NO_STORE });
}

export function resendTime(value: unknown, now = new Date()): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}

	if (typeof value !== "string") {
		throw new RequestError("scheduled_at must be an ISO 8601 time or a phrase such as in 10 minutes", 422);
	}

	const trimmed = value.trim();
	const relative = RELATIVE_TIME.exec(trimmed);

	if (relative) {
		const amount = /^an?$/iu.test(relative[1]!) ? 1 : Number(relative[1]);
		const unit = relative[2]!.toLowerCase().startsWith("mi") ? "m" : relative[2]!.toLowerCase()[0]!;
		return new Date(now.valueOf() + amount * UNIT_MS[unit]!).toISOString();
	}

	const iso = trimmed.replace(/^(\d{4}-\d{2}-\d{2}) /u, "$1T").replace(/([+-]\d{2})$/u, "$1:00");

	if (!ISO_8601.test(iso) || Number.isNaN(Date.parse(iso))) {
		throw new RequestError("scheduled_at must be an ISO 8601 time with a time zone, such as 2027-01-15T09:30:00Z, or a phrase such as in 10 minutes", 422);
	}

	return iso;
}

function base64(value: unknown, path: string): string {
	if (typeof value === "string") {
		return value.replace(/\s+/gu, "");
	}

	const bytes = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null && (value as { type?: unknown }).type === "Buffer"
			? (value as { data?: unknown }).data
			: null;

	if (!Array.isArray(bytes) || !bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
		throw new RequestError(`${path}.content must be a Base64 string`, 422);
	}

	return Buffer.from(bytes as number[]).toString("base64");
}

function resendAttachments(value: unknown): unknown {
	if (value === undefined || value === null) {
		return undefined;
	}

	if (!Array.isArray(value)) {
		throw new RequestError("attachments must be a list", 422);
	}

	return value.map((item: unknown, index) => {
		const path = `attachments[${index}]`;

		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new RequestError(`${path} must be an object`, 422);
		}

		const source = item as Record<string, unknown>;

		if (source.content === undefined || source.content === null) {
			throw new RequestError(
				source.path ? `${path}: send the file in content, this server does not download attachments from path` : `${path} must have content`,
				422,
			);
		}

		return {
			filename: source.filename,
			content: base64(source.content, path),
			...(typeof source.content_type === "string" && source.content_type && { contentType: source.content_type }),
			...(source.content_id !== undefined && source.content_id !== null && { contentId: source.content_id }),
		};
	});
}

function checkTags(value: unknown): void {
	if (value === undefined || value === null) {
		return;
	}

	const valid =
		Array.isArray(value) &&
		value.every(
			(tag: unknown) =>
				typeof tag === "object" &&
				tag !== null &&
				typeof (tag as Record<string, unknown>).name === "string" &&
				typeof (tag as Record<string, unknown>).value === "string" &&
				TAG.test((tag as Record<string, string>).name!) &&
				TAG.test((tag as Record<string, string>).value!),
		);

	if (!valid) {
		throw new RequestError("tags must be a list of { name, value } using only letters, numbers, underscores and dashes", 422);
	}
}

export function parseResendMessage(value: unknown, maxMessageBytes: number, now = new Date()): Parsed {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new RequestError("The request body must be a JSON object", 422);
	}

	const source = value as Record<string, unknown>;
	const unsupported = UNSUPPORTED.find((key) => source[key] !== undefined && source[key] !== null);

	if (unsupported) {
		throw new RequestError(`${unsupported} is not supported by this server, send html or text instead`, 422);
	}

	for (const field of ["to", "subject"]) {
		if (source[field] === undefined || source[field] === null) {
			throw new RequestError(`Missing \`${field}\` field.`, 422);
		}
	}

	checkTags(source.tags);
	const html = source.html === "" ? undefined : source.html;
	const text = source.text === "" && typeof html === "string" ? undefined : source.text;
	const scheduledAt = resendTime(source.scheduled_at, now);
	const native = Object.fromEntries(
		Object.entries({
			from: source.from,
			to: source.to,
			cc: source.cc,
			bcc: source.bcc,
			replyTo: source.reply_to,
			subject: source.subject,
			text,
			html,
			headers: source.headers,
			attachments: resendAttachments(source.attachments),
			scheduledAt,
		}).filter(([, entry]) => entry !== undefined && entry !== null),
	);

	try {
		return parseApiMessage(native, maxMessageBytes);
	} catch (error) {
		if (error instanceof RequestError) {
			throw new RequestError(error.message.replace(/^replyTo\b/u, "reply_to").replace(/^scheduledAt\b/u, "scheduled_at"), error.status === 413 ? 413 : 422);
		}

		throw error;
	}
}

function resendFailure(result: { status: number; body: Record<string, unknown> }): ResendResult {
	return resendError(result.status, typeof result.body.error === "string" ? result.body.error : "The email could not be sent");
}

function lastEvent(message: TrackedMessage): string {
	const latest = [...message.recipients]
		.filter((recipient) => recipient.status !== "queued")
		.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];

	switch (latest?.status) {
		case "delivered":
			return "delivered";
		case "deferred":
			return "delivery_delayed";
		case "bounced":
			return "bounced";
		case "suppressed":
			return "suppressed";
		case "complained":
			return "complained";
		default:
			return "sent";
	}
}

function addressList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function scheduledEmail(summary: ScheduledMessageSummary, message: Record<string, unknown>) {
	const fromName = typeof message.fromName === "string" ? message.fromName : "";
	const from = summary.from ?? (typeof message.from === "string" ? message.from : null);
	return {
		object: "email",
		id: summary.id,
		message_id: null,
		to: summary.to,
		from: from && fromName ? `${fromName} <${from}>` : from,
		created_at: summary.createdAt,
		subject: summary.subject,
		html: null,
		text: null,
		bcc: summary.bcc,
		cc: summary.cc,
		reply_to: addressList(message.replyTo),
		last_event: summary.status === "scheduled" ? "scheduled" : summary.status === "sending" ? "queued" : "failed",
		scheduled_at: summary.sendAt,
		tags: [],
	};
}

function sentEmail(message: TrackedMessage) {
	return {
		object: "email",
		id: message.id,
		message_id: message.messageId,
		to: message.recipients.map((recipient) => recipient.email),
		from: null,
		created_at: message.createdAt,
		subject: null,
		html: null,
		text: null,
		bcc: [],
		cc: [],
		reply_to: [],
		last_event: lastEvent(message),
		scheduled_at: null,
		tags: [],
	};
}

export function registerResendApiRoutes(app: Web, services: SendApiServices): void {
	const authenticate = async (context: Context): Promise<Access | Response> => {
		const access = await apiKeyAccess(services, context, "send");

		if (access === "missing") {
			return reply(context, resendError(401, "Missing API key in the authorization header", "missing_api_key"));
		}

		if (access === "scope") {
			return reply(context, resendError(403, "This API key cannot send mail", "restricted_api_key"));
		}

		if (typeof access === "string") {
			const refusal = apiKeyRefusal(access, "send");
			return reply(context, resendError(refusal.status, refusal.error));
		}

		return access;
	};

	const readBody = async (context: Context, maxMessageBytes: number): Promise<{ body: unknown } | { failure: ResendResult }> => {
		if (!jsonRequest(context)) {
			return { failure: resendError(400, "Content-Type must be application/json") };
		}

		const body = await limitedRequestBody(context, maxSendRequestBytes(maxMessageBytes));

		if (body === BODY_TOO_LARGE) {
			return { failure: resendError(413, new MessageTooLargeError(maxMessageBytes).message) };
		}

		return body === undefined ? { failure: resendError(400, "The request body must be valid JSON") } : { body };
	};

	const idempotent = async (context: Context, access: Access, scope: string, body: unknown, run: () => Promise<ResendResult>): Promise<Response> => {
		const key = context.req.headers.get("idempotency-key");

		if (key === null) {
			return reply(context, await run());
		}

		if (!validIdempotencyKey(key)) {
			return reply(context, resendError(400, "Idempotency keys, if present, must have between 1 and 256 visible ASCII characters.", "invalid_idempotency_key"));
		}

		const started = await services.apiKeys.beginIdempotent(access.identity.keyId, key, await sha256Hex(`${scope}:${JSON.stringify(body)}`));

		if (started.state === "replay") {
			return context.json(started.body, started.status as 200, { ...NO_STORE, "Idempotent-Replayed": "true" });
		}

		if (started.state === "pending") {
			return reply(context, resendError(409, "There is another request in progress with the same idempotency key.", "concurrent_idempotent_requests"));
		}

		if (started.state === "mismatch") {
			return reply(context, resendError(409, "This idempotency key was already used with a different request body.", "invalid_idempotent_request"));
		}

		let result: ResendResult;

		try {
			result = await run();
		} catch (error) {
			await services.apiKeys.releaseIdempotent(access.identity.keyId, started.keyHash).catch(() => undefined);
			throw error;
		}

		await (result.status < 300
			? services.apiKeys.completeIdempotent(access.identity.keyId, started.keyHash, result.status, result.body)
			: services.apiKeys.releaseIdempotent(access.identity.keyId, started.keyHash));
		return reply(context, result);
	};

	const parse = (value: unknown, maxMessageBytes: number): Parsed | ResendResult => {
		try {
			return parseResendMessage(value, maxMessageBytes);
		} catch (error) {
			if (error instanceof RequestError) {
				return resendError(error.status, error.message, error.message.startsWith("Missing `") ? "missing_required_field" : undefined);
			}

			throw error;
		}
	};

	const send = async (context: Context, batch: boolean): Promise<Response> => {
		const access = await authenticate(context);

		if (access instanceof Response) {
			return access;
		}

		if (!services.outboundMail) {
			return reply(context, resendError(503, "Sending mail is turned off on this server"));
		}

		const maxMessageBytes = services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES;
		const read = await readBody(context, maxMessageBytes);

		if ("failure" in read) {
			return reply(context, read.failure);
		}

		const body = read.body;

		if (!batch) {
			const parsed = parse(body, maxMessageBytes);

			if ("status" in parsed) {
				return reply(context, parsed);
			}

			return idempotent(context, access, "resend", body, async () => {
				const result = await deliverApiMessage(services, access.account, parsed.message, parsed.sendAt);
				return result.status < 300 ? { status: 200, body: { id: result.body.id } } : resendFailure(result);
			});
		}

		if (!Array.isArray(body) || body.length < 1 || body.length > MAX_BATCH) {
			return reply(context, resendError(422, `The request body must be a list of 1 to ${MAX_BATCH} emails`));
		}

		const permissive = (context.req.headers.get("x-batch-validation") ?? "").trim().toLowerCase() === "permissive";
		const parsed = body.map((item) => parse(item, maxMessageBytes));
		const invalid = parsed.findIndex((item) => "status" in item);

		if (!permissive && invalid >= 0) {
			const failure = parsed[invalid] as ResendResult & { body: { message: string } };
			return reply(context, resendError(failure.status, `emails[${invalid}]: ${failure.body.message}`));
		}

		return idempotent(context, access, `resend-batch-${permissive ? "permissive" : "strict"}`, body, async () => {
			const data: Array<{ id: unknown }> = [];
			const errors: Array<{ index: number; message: string }> = [];

			for (const [index, item] of parsed.entries()) {
				if ("status" in item) {
					errors.push({ index, message: (item.body as { message: string }).message });
					continue;
				}

				if (!permissive && errors.length > 0) {
					errors.push({ index, message: "Not sent because an earlier email in the batch failed" });
					continue;
				}

				const result = await deliverApiMessage(services, access.account, item.message, item.sendAt);

				if (result.status < 300) {
					data.push({ id: result.body.id });
					continue;
				}

				if (!permissive && data.length === 0) {
					return resendFailure(result);
				}

				errors.push({ index, message: typeof result.body.error === "string" ? result.body.error : "The email could not be sent" });
			}

			return { status: 200, body: permissive || errors.length > 0 ? { data, errors } : { data } };
		});
	};

	app.post(`${RESEND_PREFIX}/emails`, (context) => send(context, false));
	app.post(`${RESEND_PREFIX}/emails/batch`, (context) => send(context, true));

	app.get(`${RESEND_PREFIX}/emails`, async (context) => {
		const access = await authenticate(context);
		return access instanceof Response
			? access
			: reply(context, resendError(405, "Listing emails is not supported by this server, look one up by its id instead"));
	});

	app.get(`${RESEND_PREFIX}/emails/:id`, async (context) => {
		const access = await authenticate(context);

		if (access instanceof Response) {
			return access;
		}

		const id = context.params.id ?? "";

		if (!MESSAGE_ID.test(id)) {
			return reply(context, resendError(422, "The `id` must be a valid UUID.", "invalid_parameter"));
		}

		if (services.scheduledMail) {
			try {
				const { summary, message } = await services.scheduledMail.message(access.account.id, id);
				return context.json(scheduledEmail(summary, message), 200, NO_STORE);
			} catch (error) {
				if (!(error instanceof ScheduleError && error.status === 404)) {
					throw error;
				}
			}
		}

		const tracked = await services.deliveryTracking?.find(access.account.id, id);
		return tracked ? context.json(sentEmail(tracked), 200, NO_STORE) : reply(context, resendError(404, "Email not found"));
	});

	const change = async (context: Context, action: (accountId: string, id: string) => Promise<unknown>): Promise<Response> => {
		const access = await authenticate(context);

		if (access instanceof Response) {
			return access;
		}

		if (!services.scheduledMail) {
			return reply(context, resendError(503, "Scheduled sending is unavailable on this server"));
		}

		const id = context.params.id ?? "";

		if (!MESSAGE_ID.test(id)) {
			return reply(context, resendError(422, "The `id` must be a valid UUID.", "invalid_parameter"));
		}

		try {
			await action(access.account.id, id);
			return context.json({ object: "email", id }, 200, NO_STORE);
		} catch (error) {
			if (error instanceof RequestError) {
				return reply(context, resendError(error.status, error.message));
			}

			if (!(error instanceof ScheduleError)) {
				throw error;
			}

			if (error.status === 404 && (await services.deliveryTracking?.find(access.account.id, id))) {
				return reply(context, resendError(422, "This email was already sent and can no longer be changed"));
			}

			return reply(context, resendError(error.status === 409 ? 422 : error.status, error.message, error.status === 404 ? "not_found" : "validation_error"));
		}
	};

	app.patch(`${RESEND_PREFIX}/emails/:id`, (context) =>
		change(context, async (accountId, id) => {
			const body = await requestBody(context);
			const record = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
			const time = resendTime(record.scheduled_at);

			if (!time) {
				throw new RequestError("Missing `scheduled_at` field.", 422);
			}

			await services.scheduledMail!.reschedule(accountId, id, new Date(time));
		}),
	);

	app.post(`${RESEND_PREFIX}/emails/:id/cancel`, (context) => change(context, (accountId, id) => services.scheduledMail!.cancel(accountId, id)));
}
