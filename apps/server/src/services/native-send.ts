import type { Account } from "../database/account-repository.ts";
import type { MailUsageRecorder } from "../database/mail-usage-repository.ts";
import type { Suppression } from "../database/suppression-repository.ts";
import { eraseOutgoingAttachments, outgoingRecipients, type OutgoingMailMessage } from "../mail/types.ts";
import { NativeSenderUnavailableError, type NativeMailSubmitter } from "./outbound-mail.ts";
import { SendQuotaExceededError, type SendQuotaPolicy, type SendQuotaReservation } from "./quota-service.ts";
import { suppressionDetail } from "./delivery-tracking.ts";
import type { SentMessageArchive } from "./sent-message-archive.ts";

export interface SuppressionLookup {
	among(accountId: string, emails: string[]): Promise<Suppression[]>;
}

export interface NativeSendServices {
	outboundMail: NativeMailSubmitter;
	sentMessages?: SentMessageArchive;
	mailUsage?: MailUsageRecorder;
	mailQuota?: SendQuotaPolicy;
	suppressions?: SuppressionLookup;
}

export interface NativeSendResult {
	messageId: string;
	accepted: string[];
	rejected: string[];
	archived: boolean;
	queued: true;
}

export type NativeSendOutcome = { ok: true; result: NativeSendResult } | { ok: false; status: 403 | 422 | 429 | 500; error: string };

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

		const recipients = [...new Set(outgoingRecipients(outgoing).map((recipient) => recipient.toLowerCase()))];
		const held = options.trackingId && services.suppressions ? await services.suppressions.among(owner.id, recipients) : [];

		if (held.length > 0 && held.length === recipients.length) {
			return {
				ok: false,
				status: 422,
				error:
					held.length === 1 ? `${held[0]!.email} is on the suppression list of this mailbox` : "Every recipient is on the suppression list of this mailbox",
			};
		}

		const skipped = new Set(held.map((entry) => entry.email));
		const sendable = outgoingRecipients(outgoing).filter((recipient) => !skipped.has(recipient.toLowerCase())).length;
		let quotaReservation: SendQuotaReservation | undefined;

		if (services.mailQuota) {
			try {
				quotaReservation = await services.mailQuota.reserveSend(owner.id, sendable);
			} catch (error) {
				if (error instanceof SendQuotaExceededError) {
					return { ok: false, status: 429, error: error.message };
				}

				throw error;
			}
		}

		let submission;

		try {
			submission = await services.outboundMail.submit(owner.id, outgoing, new Date(), {
				...options,
				...(held.length > 0 && { suppressed: held.map((entry) => ({ email: entry.email, detail: suppressionDetail(entry) })) }),
			});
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

		return {
			ok: true,
			result: { messageId: submission.messageId, accepted: submission.queued, rejected: held.map((entry) => entry.email), archived, queued: true },
		};
	} finally {
		eraseOutgoingAttachments(outgoing);
	}
}
