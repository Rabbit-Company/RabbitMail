import type { Context, Web } from "@rabbit-company/web";
import type { MailUsageRecorder } from "../database/mail-usage-repository.ts";
import {
	DEFAULT_MAX_MESSAGE_BYTES,
	eraseOutgoingAttachments,
	MessageTooLargeError,
	maxSendRequestBytes,
	outgoingRecipients,
	parseOutgoingMailMessage,
	type OutgoingMailMessage,
} from "../mail/types.ts";
import { NativeSenderUnavailableError, type NativeMailSubmitter } from "../services/outbound-mail.ts";
import { SendQuotaExceededError, type SendQuotaPolicy, type SendQuotaReservation } from "../services/quota-service.ts";
import type { SentMessageArchive } from "../services/sent-message-archive.ts";
import { BODY_TOO_LARGE, currentAccount, jsonRequest, limitedRequestBody, originAllowed, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface NativeMailServices {
	outboundMail?: NativeMailSubmitter;
	aliases?: { sendingAddresses(accountId: string): Promise<string[]> };
	sentMessages?: SentMessageArchive;
	mailUsage?: MailUsageRecorder;
	mailQuota?: SendQuotaPolicy;
	maxMessageBytes?: () => number;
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

export function registerNativeMailRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & NativeMailServices): void {
	app.get("/api/v1/mail/native", async (context) => {
		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const sender = await services.outboundMail?.senderFor(owner.id);
		return context.json(
			{
				native: {
					address: owner.email,
					addresses: [owner.email, ...(sender ? ((await services.aliases?.sendingAddresses(owner.id)) ?? []) : [])],
					sending: Boolean(sender),
					maxMessageBytes: services.maxMessageBytes?.() ?? DEFAULT_MAX_MESSAGE_BYTES,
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

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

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

		const outgoing = read.message;

		if (outgoing.from && !(await services.outboundMail.senderFor(owner.id, outgoing.from))) {
			eraseOutgoingAttachments(outgoing);
			return context.json({ error: "You cannot send from this address" }, 403);
		}

		let quotaReservation: SendQuotaReservation | undefined;

		if (services.mailQuota) {
			try {
				quotaReservation = await services.mailQuota.reserveSend(owner.id, outgoingRecipients(outgoing).length);
			} catch (error) {
				if (error instanceof SendQuotaExceededError) {
					eraseOutgoingAttachments(outgoing);
					return context.json({ error: error.message }, 429, { "Cache-Control": "no-store" });
				}

				throw error;
			}
		}

		let submission;

		try {
			submission = await services.outboundMail.submit(owner.id, outgoing);
		} catch (error) {
			await quotaReservation?.cancel().catch(() => undefined);

			if (error instanceof NativeSenderUnavailableError) {
				return context.json({ error: error.message }, 403);
			}

			console.error("Native mail submission failed", error);
			return context.json({ error: "The message could not be queued" }, 500, {
				"Cache-Control": "no-store",
			});
		} finally {
			eraseOutgoingAttachments(outgoing);
		}

		if (quotaReservation) {
			await quotaReservation.settle(submission.queued.length).catch((error) => {
				console.error("Send quota settlement failed", error);
			});
		} else if (services.mailUsage) {
			await services.mailUsage.recordAccepted(owner.id, submission.queued.length).catch(() => undefined);
		}

		let archived = false;

		try {
			if (services.sentMessages) {
				await services.sentMessages.archive(owner.id, owner.vaultRegistration, `native:${owner.id}`, submission.raw, submission.sentAt);
				archived = true;
			}
		} catch {
			archived = false;
		} finally {
			submission.raw.fill(0);
		}

		return context.json(
			{
				result: {
					messageId: submission.messageId,
					accepted: submission.queued,
					rejected: [],
					archived,
					queued: true,
				},
			},
			202,
			{ "Cache-Control": "no-store" },
		);
	});
}
