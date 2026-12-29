import { mailLog } from "@rabbitmail/smtp";
import type { ReportedMessage } from "../database/delivery-tracking-repository.ts";
import { readMailReport } from "../mail/mail-report.ts";
import type { DeliveryTracking } from "./delivery-tracking.ts";

export interface MailReportSink {
	read(raw: Uint8Array, now?: Date): Promise<number>;
}

function tracked(message: ReportedMessage, emails: string[]): string | null {
	const delivered = message.recipients.filter((recipient) => recipient.status === "delivered");
	const named = delivered.find((recipient) => emails.includes(recipient.email));

	if (named) {
		return named.email;
	}

	return message.recipients.length === 1 && delivered.length === 1 ? delivered[0]!.email : null;
}

export class MailReportReader implements MailReportSink {
	readonly #tracking: DeliveryTracking;

	constructor(tracking: DeliveryTracking) {
		this.#tracking = tracking;
	}

	async read(raw: Uint8Array, now = new Date()): Promise<number> {
		const report = readMailReport(raw);

		if (!report) {
			return 0;
		}

		const message = await this.#tracking.reported(report.messageId);

		if (!message) {
			return 0;
		}

		let changed = 0;

		if (report.kind === "bounce") {
			for (const recipient of report.recipients) {
				const email = tracked(message, recipient.emails);

				if (email && (await this.#tracking.bouncedLater(message, email, recipient.detail, recipient.status, now))) {
					changed += 1;
					mailLog("outbound.reported", { id: message.trackingId, result: "bounced", to: [email], detail: recipient.detail });
				}
			}

			return changed;
		}

		const email = tracked(message, report.recipients);

		if (email && (await this.#tracking.complained(message, email, now))) {
			changed += 1;
			mailLog("outbound.reported", { id: message.trackingId, result: "complained", to: [email], detail: report.feedbackType });
		}

		return changed;
	}
}
