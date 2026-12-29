import type { Context, Web } from "@rabbit-company/web";
import type { Account, AccountRepository } from "../database/account-repository.ts";
import { sha256Hex, type ApiKeyRepository } from "../database/api-key-repository.ts";
import type { MailUsageRecorder } from "../database/mail-usage-repository.ts";
import { htmlText } from "../mail/message-content.ts";
import { DEFAULT_MAX_MESSAGE_BYTES, MessageTooLargeError, maxSendRequestBytes, parseOutgoingMailMessage, type OutgoingMailMessage } from "../mail/types.ts";
import { overallStatus, type DeliveryTracking } from "../services/delivery-tracking.ts";
import { sendNativeMessage } from "../services/native-send.ts";
import type { SuppressionLookup } from "../services/native-send.ts";
import type { NativeMailSubmitter } from "../services/outbound-mail.ts";
import type { SendQuotaPolicy } from "../services/quota-service.ts";
import { ScheduleError, type ScheduledMailService, type ScheduledMessageSummary } from "../services/scheduled-mail.ts";
import type { SentMessageArchive } from "../services/sent-message-archive.ts";
import { apiKeyOrResponse, type ApiKeyAccess } from "./api-access.ts";
import { BODY_TOO_LARGE, jsonRequest, limitedRequestBody, requestBody } from "./auth.ts";

export interface SendApiServices {
	accounts: AccountRepository;
	apiKeys: ApiKeyRepository;
	outboundMail?: NativeMailSubmitter;
	sentMessages?: SentMessageArchive;
	mailUsage?: MailUsageRecorder;
	mailQuota?: SendQuotaPolicy;
	maxMessageBytes?: () => number;
	scheduledMail?: ScheduledMailService;
	deliveryTracking?: DeliveryTracking;
	suppressions?: SuppressionLookup;
}

const FIELDS = ["from", "to", "cc", "bcc", "replyTo", "subject", "text", "html", "headers", "attachments", "scheduledAt", "inReplyTo", "references"];
const ATTACHMENT_FIELDS = ["filename", "content", "contentType", "contentId"];
export const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/u;
export const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const NO_STORE = { "Cache-Control": "no-store" };

export class RequestError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 413 | 422 = 400,
	) {
		super(message);
		this.name = "RequestError";
	}
}

function addresses(value: unknown, path: string): unknown {
	return typeof value === "string"
		? [value]
		: value === undefined || Array.isArray(value)
			? value
			: badField(path, "must be an address or a list of addresses");
}

function badField(path: string, problem: string): never {
	throw new RequestError(`${path} ${problem}`);
}

function sender(value: unknown): { from?: string; fromName?: string } {
	if (value === undefined) {
		return {};
	}

	if (typeof value !== "string") {
		return badField("from", "must be an address such as info@example.com or Name <info@example.com>");
	}

	const named = /^\s*(.*?)\s*<\s*([^<>\s]+)\s*>\s*$/u.exec(value);

	if (!named) {
		return { from: value };
	}

	const name = (named[1] ?? "").replace(/^"(.*)"$/u, "$1").trim();
	return { from: named[2]!, ...(name && { fromName: name }) };
}

function contentType(value: unknown, filename: unknown): unknown {
	const guessed = typeof filename === "string" ? Bun.file(filename).type : "application/octet-stream";
	const chosen = value === undefined ? guessed : value;
	return typeof chosen === "string" ? (chosen.split(";")[0] ?? "").trim() : chosen;
}

function attachments(value: unknown): unknown {
	if (value === undefined) {
		return undefined;
	}

	if (!Array.isArray(value)) {
		return badField("attachments", "must be a list");
	}

	return value.map((item, index) => {
		if (typeof item !== "object" || item === null || Array.isArray(item) || Object.keys(item).some((key) => !ATTACHMENT_FIELDS.includes(key))) {
			return badField(`attachments[${index}]`, "must have filename, content and optionally contentType and contentId");
		}

		const source = item as Record<string, unknown>;
		return {
			filename: source.filename,
			contentType: contentType(source.contentType, source.filename),
			content: source.content,
			...(source.contentId !== undefined && { contentId: source.contentId }),
		};
	});
}

function bracketed(value: unknown, path: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		return badField(path, "must be a Message-ID such as <id@example.com>");
	}

	const trimmed = value.trim();
	const result = trimmed.startsWith("<") ? trimmed : `<${trimmed}>`;
	return /^<[^\s<>]{1,990}>$/u.test(result) ? result : badField(path, "must be a Message-ID such as <id@example.com>");
}

export function threading(
	source: Record<string, unknown>,
	names: { inReplyTo: string; references: string } = { inReplyTo: "inReplyTo", references: "references" },
): { headers: unknown; inReplyTo?: string; references?: string[] } {
	let headers = source.headers;
	let inReplyTo = source[names.inReplyTo];
	let references = source[names.references];

	if (typeof headers === "object" && headers !== null && !Array.isArray(headers)) {
		const rest: Record<string, unknown> = {};

		for (const [name, value] of Object.entries(headers)) {
			const lower = name.toLowerCase();

			if (lower === "in-reply-to" || lower === "references") {
				if ((lower === "in-reply-to" ? inReplyTo : references) !== undefined) {
					badField(`headers.${name}`, `cannot be set together with ${lower === "in-reply-to" ? names.inReplyTo : names.references}`);
				}

				if (lower === "in-reply-to") {
					inReplyTo = value;
				} else {
					references = value;
				}
			} else {
				rest[name] = value;
			}
		}

		headers = Object.keys(rest).length > 0 ? rest : undefined;
	}

	const parent = inReplyTo === undefined || inReplyTo === null ? undefined : bracketed(inReplyTo, names.inReplyTo);
	const list =
		references === undefined || references === null
			? parent
				? [parent]
				: undefined
			: typeof references === "string"
				? references
						.split(/\s+/u)
						.filter(Boolean)
						.map((entry) => bracketed(entry, names.references))
				: Array.isArray(references)
					? references.map((entry, index) => bracketed(entry, `${names.references}[${index}]`))
					: badField(names.references, "must be a list of Message-IDs");

	return { headers, ...(parent && { inReplyTo: parent }), ...(list && list.length > 0 && { references: list }) };
}

function scheduledAt(value: unknown, field = "scheduledAt"): Date | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}

	if (typeof value !== "string" || !ISO_8601.test(value) || Number.isNaN(Date.parse(value))) {
		return badField(field, "must be an ISO 8601 time with a time zone, such as 2027-01-15T09:30:00Z");
	}

	return new Date(value);
}

export function parseApiMessage(value: unknown, maxMessageBytes: number): { message: OutgoingMailMessage; sendAt?: Date } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new RequestError("The request body must be a JSON object");
	}

	const source = value as Record<string, unknown>;
	const unknown = Object.keys(source).filter((key) => !FIELDS.includes(key));

	if (unknown.length > 0) {
		throw new RequestError(`Unknown field ${unknown[0]}. Fields are ${FIELDS.join(", ")}`);
	}

	if (source.to === undefined || source.subject === undefined) {
		throw new RequestError("to and subject are required");
	}

	if (source.text === undefined && source.html === undefined) {
		throw new RequestError("Provide text, html or both");
	}

	if (source.html !== undefined && typeof source.html !== "string") {
		badField("html", "must be a string");
	}

	const sendAt = scheduledAt(source.scheduledAt);
	const thread = threading(source);
	const translated = Object.fromEntries(
		Object.entries({
			...sender(source.from),
			to: addresses(source.to, "to"),
			cc: addresses(source.cc, "cc"),
			bcc: addresses(source.bcc, "bcc"),
			replyTo: addresses(source.replyTo, "replyTo"),
			subject: source.subject,
			text: source.text ?? htmlText(source.html as string).visible,
			html: source.html,
			headers: thread.headers,
			inReplyTo: thread.inReplyTo,
			references: thread.references,
			attachments: attachments(source.attachments),
		}).filter(([, entry]) => entry !== undefined),
	);

	try {
		return { message: parseOutgoingMailMessage(translated, { allowFrom: true, maxMessageBytes }), ...(sendAt && { sendAt }) };
	} catch (error) {
		if (error instanceof MessageTooLargeError) {
			throw new RequestError(error.message, 413);
		}

		if (error instanceof TypeError) {
			throw new RequestError(error.message.replace(/^message\./u, ""));
		}

		throw error;
	}
}

function scheduledView(summary: ScheduledMessageSummary) {
	return {
		id: summary.id,
		status: summary.status,
		scheduledAt: summary.sendAt,
		error: summary.error,
		from: summary.from,
		to: summary.to,
		cc: summary.cc,
		bcc: summary.bcc,
		subject: summary.subject,
	};
}

export function validIdempotencyKey(key: string): boolean {
	return key.length >= 1 && key.length <= 256 && !/[^\x21-\x7e]/u.test(key);
}

export async function deliverApiMessage(
	services: SendApiServices,
	account: Account,
	message: OutgoingMailMessage,
	sendAt: Date | undefined,
): Promise<{ status: number; body: Record<string, unknown> }> {
	if (sendAt) {
		if (!services.scheduledMail) {
			return { status: 503, body: { error: "Scheduled sending is unavailable on this server" } };
		}

		try {
			const summary = await services.scheduledMail.schedule(account, message, sendAt, new Date(), { tracked: Boolean(services.deliveryTracking) });
			return { status: 201, body: { id: summary.id, status: "scheduled", scheduledAt: summary.sendAt } };
		} catch (error) {
			if (error instanceof ScheduleError) {
				return { status: error.status, body: { error: error.message } };
			}

			throw error;
		}
	}

	const trackingId = crypto.randomUUID();
	const outcome = await sendNativeMessage(
		account,
		message,
		{
			outboundMail: services.outboundMail!,
			...(services.sentMessages && { sentMessages: services.sentMessages }),
			...(services.mailUsage && { mailUsage: services.mailUsage }),
			...(services.mailQuota && { mailQuota: services.mailQuota }),
			...(services.suppressions && { suppressions: services.suppressions }),
		},
		{ trackingId },
	);

	return outcome.ok
		? {
				status: 202,
				body: { id: trackingId, messageId: outcome.result.messageId, status: "queued", accepted: outcome.result.accepted, rejected: outcome.result.rejected },
			}
		: { status: outcome.status, body: { error: outcome.error } };
}

export function registerSendApiRoutes(app: Web, services: SendApiServices): void {
	const authenticate = async (context: Context): Promise<ApiKeyAccess | Response> => {
		return apiKeyOrResponse(services, context, "send");
	};

	const scheduled = (context: Context): ScheduledMailService | Response =>
		services.scheduledMail ?? context.json({ error: "Scheduled sending is unavailable on this server" }, 503, NO_STORE);

	const scheduleFailure = (context: Context, error: unknown): Response => {
		if (error instanceof ScheduleError) {
			return context.json({ error: error.message }, error.status, NO_STORE);
		}

		throw error;
	};

	app.post("/api/v1/emails", async (context) => {
		const access = await authenticate(context);

		if (access instanceof Response) {
			return access;
		}

		if (!services.outboundMail) {
			return context.json({ error: "Sending mail is turned off on this server" }, 503, NO_STORE);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415, NO_STORE);
		}

		const maxMessageBytes = services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES;
		const body = await limitedRequestBody(context, maxSendRequestBytes(maxMessageBytes));

		if (body === BODY_TOO_LARGE) {
			return context.json({ error: new MessageTooLargeError(maxMessageBytes).message }, 413, NO_STORE);
		}

		if (body === undefined) {
			return context.json({ error: "The request body must be valid JSON" }, 400, NO_STORE);
		}

		const idempotencyKey = context.req.headers.get("idempotency-key");

		if (idempotencyKey !== null && !validIdempotencyKey(idempotencyKey)) {
			return context.json({ error: "Idempotency-Key must be 1 to 256 visible ASCII characters" }, 400, NO_STORE);
		}

		let parsed: { message: OutgoingMailMessage; sendAt?: Date };

		try {
			parsed = parseApiMessage(body, maxMessageBytes);
		} catch (error) {
			if (error instanceof RequestError) {
				return context.json({ error: error.message }, error.status, NO_STORE);
			}

			throw error;
		}

		let idempotent: string | null = null;

		if (idempotencyKey !== null) {
			const started = await services.apiKeys.beginIdempotent(access.identity.keyId, idempotencyKey, await sha256Hex(JSON.stringify(body)));

			if (started.state === "replay") {
				return context.json(started.body, started.status as 200, { ...NO_STORE, "Idempotent-Replayed": "true" });
			}

			if (started.state === "pending") {
				return context.json({ error: "A request with this Idempotency-Key is still being processed" }, 409, NO_STORE);
			}

			if (started.state === "mismatch") {
				return context.json({ error: "This Idempotency-Key was already used for a different request" }, 422, NO_STORE);
			}

			idempotent = started.keyHash;
		}

		let result: { status: number; body: unknown };

		try {
			result = await deliverApiMessage(services, access.account, parsed.message, parsed.sendAt);
		} catch (error) {
			if (idempotent) {
				await services.apiKeys.releaseIdempotent(access.identity.keyId, idempotent).catch(() => undefined);
			}

			throw error;
		}

		if (idempotent) {
			await (result.status < 300
				? services.apiKeys.completeIdempotent(access.identity.keyId, idempotent, result.status, result.body)
				: services.apiKeys.releaseIdempotent(access.identity.keyId, idempotent));
		}

		return context.json(result.body, result.status as 200, NO_STORE);
	});

	const sentView = async (accountId: string, id: string) => {
		const tracked = await services.deliveryTracking?.find(accountId, id);
		return tracked
			? { id: tracked.id, status: overallStatus(tracked), messageId: tracked.messageId, createdAt: tracked.createdAt, recipients: tracked.recipients }
			: null;
	};

	const changeFailure = async (context: Context, accountId: string, id: string, error: unknown): Promise<Response> => {
		if (error instanceof ScheduleError && error.status === 404 && (await sentView(accountId, id))) {
			return context.json({ error: "This message was already sent and can no longer be changed" }, 409, NO_STORE);
		}

		return scheduleFailure(context, error);
	};

	app.get("/api/v1/emails/:id", async (context) => {
		const access = await authenticate(context);

		if (access instanceof Response) {
			return access;
		}

		const id = context.params.id ?? "";

		if (!MESSAGE_ID.test(id)) {
			return context.json({ error: "The message was not found" }, 404, NO_STORE);
		}

		if (services.scheduledMail) {
			try {
				return context.json(scheduledView((await services.scheduledMail.message(access.account.id, id)).summary), 200, NO_STORE);
			} catch (error) {
				if (!(error instanceof ScheduleError && error.status === 404)) {
					return scheduleFailure(context, error);
				}
			}
		}

		const sent = await sentView(access.account.id, id);
		return sent ? context.json(sent, 200, NO_STORE) : context.json({ error: "The message was not found" }, 404, NO_STORE);
	});

	app.patch("/api/v1/emails/:id", async (context) => {
		const access = await authenticate(context);

		if (access instanceof Response) {
			return access;
		}

		const service = scheduled(context);

		if (service instanceof Response) {
			return service;
		}

		const id = context.params.id ?? "";
		const body = await requestBody(context);
		const keys = typeof body === "object" && body !== null && !Array.isArray(body) ? Object.keys(body) : [];

		if (keys.length !== 1 || keys[0] !== "scheduledAt") {
			return context.json({ error: "Send only scheduledAt to move a scheduled message" }, 400, NO_STORE);
		}

		if (!MESSAGE_ID.test(id)) {
			return context.json({ error: "The scheduled message was not found" }, 404, NO_STORE);
		}

		try {
			const sendAt = scheduledAt((body as Record<string, unknown>).scheduledAt);

			if (!sendAt) {
				return context.json({ error: "scheduledAt is required" }, 400, NO_STORE);
			}

			return context.json(scheduledView(await service.reschedule(access.account.id, id, sendAt)), 200, NO_STORE);
		} catch (error) {
			if (error instanceof RequestError) {
				return context.json({ error: error.message }, error.status, NO_STORE);
			}

			return changeFailure(context, access.account.id, id, error);
		}
	});

	app.delete("/api/v1/emails/:id", async (context) => {
		const access = await authenticate(context);

		if (access instanceof Response) {
			return access;
		}

		const service = scheduled(context);

		if (service instanceof Response) {
			return service;
		}

		const id = context.params.id ?? "";

		if (!MESSAGE_ID.test(id)) {
			return context.json({ error: "The scheduled message was not found" }, 404, NO_STORE);
		}

		try {
			await service.cancel(access.account.id, id);
			return new Response(null, { status: 204 });
		} catch (error) {
			return changeFailure(context, access.account.id, id, error);
		}
	});
}
