import type { Context, Web } from "@rabbit-company/web";
import type { Account } from "../database/account-repository.ts";
import type { MailUsageRecorder } from "../database/mail-usage-repository.ts";
import type { SendClaimRepository } from "../database/send-claim-repository.ts";
import { DEFAULT_MAX_MESSAGE_BYTES, MessageTooLargeError, maxSendRequestBytes, parseOutgoingMailMessage, type OutgoingMailMessage } from "../mail/types.ts";
import { sendNativeMessage } from "../services/native-send.ts";
import { NativeSenderUnavailableError, type NativeMailSubmitter } from "../services/outbound-mail.ts";
import type { SendQuotaPolicy } from "../services/quota-service.ts";
import { ScheduleError, type ScheduledMailService } from "../services/scheduled-mail.ts";
import type { SentMessageArchive } from "../services/sent-message-archive.ts";
import { validIdempotencyKey } from "./send-api.ts";
import {
	BODY_TOO_LARGE,
	currentAccess,
	jsonRequest,
	limitedRequestBody,
	originAllowed,
	requestBody,
	type AuthRouteConfig,
	type AuthServices,
	type CurrentAccess,
} from "./auth.ts";

export interface NativeMailServices {
	outboundMail?: NativeMailSubmitter;
	aliases?: { sendingAddresses(accountId: string): Promise<string[]> };
	sentMessages?: SentMessageArchive;
	mailUsage?: MailUsageRecorder;
	mailQuota?: SendQuotaPolicy;
	maxMessageBytes?: () => number;
	sendClaims?: SendClaimRepository;
	scheduledMail?: ScheduledMailService;
	scheduledLimit?: () => Promise<number>;
	protectedMessages?: object;
}

const SCHEDULED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function scheduleFailure(context: Context, error: unknown): Response {
	if (error instanceof ScheduleError) {
		return context.json({ error: error.message }, error.status, { "Cache-Control": "no-store" });
	}

	throw error;
}

export async function readOutgoingMessage(
	context: Context,
	maxMessageBytes: number,
	options: { allowFrom?: boolean } = {},
): Promise<{ message: OutgoingMailMessage } | { error: string; status: 400 | 413 }> {
	const tooLarge = new MessageTooLargeError(maxMessageBytes);
	const body = await limitedRequestBody(context, maxSendRequestBytes(maxMessageBytes));

	if (body === BODY_TOO_LARGE) {
		return { error: tooLarge.message, status: 413 };
	}

	try {
		return { message: parseOutgoingMailMessage(body, { ...options, maxMessageBytes }) };
	} catch (error) {
		if (error instanceof MessageTooLargeError) {
			return { error: error.message, status: 413 };
		}

		if (error instanceof TypeError) {
			return { error: error.message, status: 400 };
		}

		throw error;
	}
}

async function delegatedMessage(services: AuthServices, access: CurrentAccess, message: OutgoingMailMessage): Promise<OutgoingMailMessage> {
	if (!access.delegate || !services.sharedMailboxes) {
		return message;
	}

	const fromName = await services.sharedMailboxes.fromName(access.account.id, access.delegate.memberId, message.fromName?.trim() || undefined);
	return fromName ? { ...message, fromName } : message;
}

export function registerNativeMailRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & NativeMailServices): void {
	app.get("/api/v1/mail/native", async (context) => {
		const access = await currentAccess(context, services);

		if (!access) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const owner = access.account;
		const sender = access.delegate?.role === "read" ? null : await services.outboundMail?.senderFor(owner.id);
		return context.json(
			{
				native: {
					address: owner.email,
					addresses: [owner.email, ...(sender ? ((await services.aliases?.sendingAddresses(owner.id)) ?? []) : [])],
					sending: Boolean(sender),
					maxMessageBytes: services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES,
					scheduledLimit: sender && services.scheduledMail ? ((await services.scheduledLimit?.()) ?? 0) : 0,
					protectedMessages: Boolean(sender && services.protectedMessages),
				},
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.post("/api/v1/mail/send", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const access = await currentAccess(context, services);

		if (!access) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const owner = access.account;

		if (!services.outboundMail) {
			return context.json({ error: "Native mail sending is unavailable" }, 503);
		}

		if (!(await services.outboundMail.senderFor(owner.id))) {
			return context.json({ error: new NativeSenderUnavailableError().message }, 403);
		}

		const read = await readOutgoingMessage(context, services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES, { allowFrom: true });

		if ("error" in read) {
			return context.json({ error: read.error }, read.status);
		}

		const key = context.req.headers.get("idempotency-key");

		if (key !== null && !validIdempotencyKey(key)) {
			return context.json({ error: "Idempotency-Key must be 1 to 256 visible ASCII characters" }, 400, { "Cache-Control": "no-store" });
		}

		const claims = key !== null ? services.sendClaims : undefined;
		const claim = claims && key !== null ? await claims.claim(owner.id, key) : "new";

		if (claim === "sent") {
			return context.json({ error: "This message was already sent", alreadySent: true }, 409, { "Cache-Control": "no-store" });
		}

		if (claim === "busy") {
			return context.json({ error: "This message is still being sent" }, 409, { "Cache-Control": "no-store" });
		}

		const message = await delegatedMessage(services, access, read.message);
		let outcome: Awaited<ReturnType<typeof sendNativeMessage>>;

		try {
			outcome = await sendNativeMessage(owner, message, {
				outboundMail: services.outboundMail,
				...(services.sentMessages && { sentMessages: services.sentMessages }),
				...(services.mailUsage && { mailUsage: services.mailUsage }),
				...(services.mailQuota && { mailQuota: services.mailQuota }),
			});
		} catch (error) {
			if (claims && key !== null) await claims.release(owner.id, key);
			throw error;
		}

		if (!outcome.ok) {
			if (claims && key !== null) await claims.release(owner.id, key);
			return context.json({ error: outcome.error }, outcome.status, { "Cache-Control": "no-store" });
		}

		if (claims && key !== null) await claims.finish(owner.id, key);

		if (access.delegate) {
			const member = await services.sharedMailboxes?.member(access.delegate.memberId);
			await services.sharedMailboxes?.record(owner.id, member?.email ?? "", "sent", "message", [outcome.result.messageId]);
		}

		return context.json({ result: outcome.result }, 202, { "Cache-Control": "no-store" });
	});

	const scheduledOwner = async (
		context: Context,
		mutation: boolean,
	): Promise<{ owner: Account; access: CurrentAccess; scheduled: ScheduledMailService } | Response> => {
		if (mutation && !originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const access = await currentAccess(context, services);

		if (!access) {
			return context.json({ error: "Authentication required" }, 401);
		}

		if (!services.scheduledMail) {
			return context.json({ error: "Scheduled sending is unavailable" }, 503);
		}

		return { owner: access.account, access, scheduled: services.scheduledMail };
	};

	app.get("/api/v1/mail/scheduled", async (context) => {
		const access = await scheduledOwner(context, false);

		if (access instanceof Response) {
			return access;
		}

		return context.json({ scheduled: await access.scheduled.list(access.owner.id), limit: (await services.scheduledLimit?.()) ?? 0 }, 200, {
			"Cache-Control": "no-store",
		});
	});

	app.post("/api/v1/mail/scheduled", async (context) => {
		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const access = await scheduledOwner(context, true);

		if (access instanceof Response) {
			return access;
		}

		const sendAt = new Date(new URL(context.req.url).searchParams.get("sendAt") ?? "");
		const read = await readOutgoingMessage(context, services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES, { allowFrom: true });

		if ("error" in read) {
			return context.json({ error: read.error }, read.status);
		}

		try {
			const message = await delegatedMessage(services, access.access, read.message);
			const scheduled = await access.scheduled.schedule(access.owner, message, sendAt);

			if (access.access.delegate) {
				const member = await services.sharedMailboxes?.member(access.access.delegate.memberId);
				await services.sharedMailboxes?.record(access.owner.id, member?.email ?? "", "scheduled", "scheduled", [scheduled.id]);
			}

			return context.json({ scheduled }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			return scheduleFailure(context, error);
		}
	});

	app.get("/api/v1/mail/scheduled/:id", async (context) => {
		const access = await scheduledOwner(context, false);

		if (access instanceof Response) {
			return access;
		}

		const id = context.params.id ?? "";

		if (!SCHEDULED_ID.test(id)) {
			return context.json({ error: "The scheduled message was not found" }, 404);
		}

		try {
			return context.json(await access.scheduled.message(access.owner.id, id), 200, { "Cache-Control": "no-store" });
		} catch (error) {
			return scheduleFailure(context, error);
		}
	});

	app.patch("/api/v1/mail/scheduled/:id", async (context) => {
		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const access = await scheduledOwner(context, true);

		if (access instanceof Response) {
			return access;
		}

		const id = context.params.id ?? "";
		const body = await requestBody(context);
		const sendAt = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).sendAt : undefined;

		if (!SCHEDULED_ID.test(id)) {
			return context.json({ error: "The scheduled message was not found" }, 404);
		}

		if (typeof sendAt !== "string" || sendAt.length > 40) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			return context.json({ scheduled: await access.scheduled.reschedule(access.owner.id, id, new Date(sendAt)) }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			return scheduleFailure(context, error);
		}
	});

	app.delete("/api/v1/mail/scheduled/:id", async (context) => {
		const access = await scheduledOwner(context, true);

		if (access instanceof Response) {
			return access;
		}

		const id = context.params.id ?? "";

		if (!SCHEDULED_ID.test(id)) {
			return context.json({ error: "The scheduled message was not found" }, 404);
		}

		try {
			await access.scheduled.cancel(access.owner.id, id);
			return context.json({ ok: true }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			return scheduleFailure(context, error);
		}
	});
}
