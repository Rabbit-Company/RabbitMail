import type { Account } from "../database/account-repository.ts";
import type { MailUsageRecorder } from "../database/mail-usage-repository.ts";
import { eraseOutgoingAttachments, outgoingRecipients, type OutgoingMailMessage } from "../mail/types.ts";
import { NativeSenderUnavailableError, type NativeMailSubmitter } from "./outbound-mail.ts";
import { SendQuotaExceededError, type SendQuotaPolicy, type SendQuotaReservation } from "./quota-service.ts";
import type { SentMessageArchive } from "./sent-message-archive.ts";

export interface NativeSendServices {
	outboundMail: NativeMailSubmitter;
	sentMessages?: SentMessageArchive;
	mailUsage?: MailUsageRecorder;
	mailQuota?: SendQuotaPolicy;
}

export interface NativeSendResult {
	messageId: string;
	accepted: string[];
	rejected: string[];
	archived: boolean;
	queued: true;
}

export type NativeSendOutcome = { ok: true; result: NativeSendResult } | { ok: false; status: 403 | 429 | 500; error: string };

export async function sendNativeMessage(
	owner: Account,
	outgoing: OutgoingMailMessage,
	services: NativeSendServices,
	options: { trackingId?: string } = {},
): Promise<NativeSendOutcome> {
	try {
		if (!(await services.outboundMail.senderFor(owner.id, outgoing.from))) {
			return { ok: false, status: 403, error: outgoing.from ? "You cannot send from this address" : new NativeSenderUnavailableError().message };
		}

		let quotaReservation: SendQuotaReservation | undefined;

		if (services.mailQuota) {
			try {
				quotaReservation = await services.mailQuota.reserveSend(owner.id, outgoingRecipients(outgoing).length);
			} catch (error) {
				if (error instanceof SendQuotaExceededError) {
					return { ok: false, status: 429, error: error.message };
				}

				throw error;
			}
		}

		let submission;

		try {
			submission = await services.outboundMail.submit(owner.id, outgoing, new Date(), options);
		} catch (error) {
			await quotaReservation?.cancel().catch(() => undefined);

			if (error instanceof NativeSenderUnavailableError) {
				return { ok: false, status: 403, error: error.message };
			}

			console.error("Native mail submission failed", error);
			return { ok: false, status: 500, error: "The message could not be queued" };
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

		return { ok: true, result: { messageId: submission.messageId, accepted: submission.queued, rejected: [], archived, queued: true } };
	} finally {
		eraseOutgoingAttachments(outgoing);
	}
}
