import type { MailSubmission, SubmissionResult } from "@rabbitmail/smtp";
import type { AppPasswordIdentity, AppPasswordRepository } from "../database/app-password-repository.ts";
import type { MailUsageRecorder } from "../database/mail-usage-repository.ts";
import { headerAddresses, splitMessage } from "../mail/headers.ts";
import { NativeSenderUnavailableError, type OutboundMailService } from "./outbound-mail.ts";
import type { SecurityLog } from "./security-log.ts";
import { SendQuotaExceededError, SendRateExceededError, type SendQuotaPolicy, type SendQuotaReservation } from "./quota-service.ts";

export type SubmissionIdentity = AppPasswordIdentity;

export type { MailSubmission, SubmissionResult };

export class MailSubmissionService implements MailSubmission {
	readonly #appPasswords: AppPasswordRepository;
	readonly #outbound: OutboundMailService;
	readonly #quota: SendQuotaPolicy | undefined;
	readonly #usage: MailUsageRecorder | undefined;
	readonly #serverName: string;
	#securityLog: SecurityLog | undefined;

	constructor(appPasswords: AppPasswordRepository, outbound: OutboundMailService, serverName: string, quota?: SendQuotaPolicy, usage?: MailUsageRecorder) {
		this.#appPasswords = appPasswords;
		this.#outbound = outbound;
		this.#serverName = serverName;
		this.#quota = quota;
		this.#usage = usage;
	}

	useSecurityLog(securityLog: SecurityLog): void {
		this.#securityLog = securityLog;
	}

	authenticate(username: string, password: string, remoteAddress?: string): Promise<SubmissionIdentity | null> {
		return (this.#securityLog ? this.#securityLog.appPasswords(this.#appPasswords, "smtp", remoteAddress) : this.#appPasswords).authenticate(
			username,
			password,
		);
	}

	async submit(identity: SubmissionIdentity, recipients: string[], raw: Uint8Array, now = new Date()): Promise<SubmissionResult> {
		const refuse = (message: string): SubmissionResult => ({
			accepted: false,
			permanent: true,
			message,
		});

		if (!(await this.#outbound.senderFor(identity.accountId))) {
			return refuse("This mailbox is not allowed to send mail");
		}

		const message = splitMessage(raw);

		if (!message) {
			return refuse("Message headers are malformed");
		}

		const from = message.headers.filter((header) => header.name === "from");
		const authors = from.flatMap((header) => headerAddresses(header.value));

		const author = authors[0];
		const sender = from.length === 1 && authors.length === 1 && author ? await this.#outbound.senderFor(identity.accountId, author) : null;

		if (!sender) {
			return refuse(`From header must be ${identity.email} or one of its aliases`);
		}

		const senders = message.headers.filter((header) => header.name === "sender").flatMap((header) => headerAddresses(header.value));

		if (senders.some((address) => address !== sender.email)) {
			return refuse(`Sender header must be ${sender.email}`);
		}

		const existingId = message.headers.find((header) => header.name === "message-id")?.value;
		const messageId = existingId || `<${crypto.randomUUID()}@${sender.email.slice(sender.email.lastIndexOf("@") + 1)}>`;
		const lines = [
			`Received: from authenticated mail app by ${this.#serverName} with ESMTPSA;`,
			`\t${now.toUTCString().replace("GMT", "+0000")}`,
			...(existingId ? [] : [`Message-ID: ${messageId}`]),
			...(message.headers.some((header) => header.name === "date") ? [] : [`Date: ${now.toUTCString().replace("GMT", "+0000")}`]),
			...message.headers.filter((header) => header.name !== "bcc").map((header) => header.raw),
		];
		const prepared = Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"), message.body]);
		let reservation: SendQuotaReservation | undefined;

		try {
			if (this.#quota) {
				try {
					reservation = await this.#quota.reserveSend(identity.accountId, recipients.length);
				} catch (error) {
					if (error instanceof SendRateExceededError) {
						return { accepted: false, permanent: false, message: error.message };
					}

					if (error instanceof SendQuotaExceededError) {
						return refuse(error.message);
					}

					throw error;
				}
			}

			let id: string;

			try {
				id = await this.#outbound.submitRaw(identity.accountId, recipients, prepared, messageId, now, sender.email);
			} catch (error) {
				await reservation?.cancel().catch(() => undefined);

				if (error instanceof NativeSenderUnavailableError) {
					return refuse("This mailbox is not allowed to send mail");
				}

				console.error("Mail submission failed", error);
				return { accepted: false, permanent: false, message: "Message could not be queued" };
			}

			if (reservation) {
				await reservation.settle(recipients.length).catch((error) => {
					console.error("Send quota settlement failed", error);
				});
			} else {
				await this.#usage?.recordAccepted(identity.accountId, recipients.length).catch(() => undefined);
			}

			return { accepted: true, id };
		} finally {
			prepared.fill(0);
		}
	}
}
