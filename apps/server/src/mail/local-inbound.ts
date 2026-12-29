import { mailLog, type InboundEnvelope, type InboundHandler, type RecipientDecision, type SmtpReply } from "@rabbitmail/smtp";
import { isReportAddress, type ReportCollector } from "../services/dmarc-reports.ts";
import type { InboundMailDelivery } from "../services/inbound-mail-delivery.ts";
import type { MailReportSink } from "../services/mail-reports.ts";
import type { MailFilter, MailFilterVerdict } from "./mail-filter.ts";
import type { MailAnalyzer, MessageAssessment } from "./mail-analyzer.ts";
import { isSrsAddress } from "./srs.ts";

export interface BounceRelay {
	accepts(address: string): Promise<boolean>;
	relay(address: string, raw: Uint8Array): Promise<boolean>;
}

export class LocalInbound implements InboundHandler {
	readonly #delivery: InboundMailDelivery;
	readonly #filter: MailFilter | undefined;
	readonly #analyzer: MailAnalyzer | undefined;
	readonly #source: string | undefined;
	readonly #shared: { bounces?: BounceRelay; reports?: ReportCollector; feedback?: MailReportSink };

	constructor(
		delivery: InboundMailDelivery,
		filter?: MailFilter,
		analyzer?: MailAnalyzer,
		source?: string,
		shared: { bounces?: BounceRelay; reports?: ReportCollector; feedback?: MailReportSink } = {},
	) {
		this.#delivery = delivery;
		this.#filter = filter;
		this.#analyzer = analyzer;
		this.#source = source;
		this.#shared = shared;
	}

	withSource(source: string): LocalInbound {
		return new LocalInbound(this.#delivery, this.#filter, this.#analyzer, source, this.#shared);
	}

	useBounceRelay(relay: BounceRelay): void {
		this.#shared.bounces = relay;
	}

	useReportCollector(collector: ReportCollector): void {
		this.#shared.reports = collector;
	}

	useMailReports(reader: MailReportSink): void {
		this.#shared.feedback = reader;
	}

	async acceptsRecipient(email: string): Promise<RecipientDecision> {
		const decision = await this.#recipientDecision(email);

		if (decision === "reject" && this.#source) {
			mailLog("smtp.recipient", { via: this.#source, result: "refused", to: [email] });
		}

		return decision;
	}

	async #recipientDecision(email: string): Promise<RecipientDecision> {
		if (this.#shared.bounces && isSrsAddress(email)) {
			return (await this.#shared.bounces.accepts(email)) ? "accept" : "reject";
		}

		if (this.#shared.reports && isReportAddress(email) && (await this.#shared.reports.accepts(email))) {
			return "accept";
		}

		return (await this.#delivery.acceptsRecipient(email)) ? "accept" : "reject";
	}

	async #relayBounces(envelope: InboundEnvelope, recipients: string[], raw: Uint8Array): Promise<SmtpReply | null> {
		const relay = this.#shared.bounces;

		if (recipients.length === 0 || !relay) {
			return null;
		}

		if (envelope.sender !== "") {
			this.#log({ ...envelope, recipients }, "rejected", { bytes: raw.byteLength, detail: "forwarding address only accepts delivery reports" });
			return { code: 550, text: "5.7.1 This address only accepts delivery status notifications" };
		}

		if (envelope.junk) {
			this.#log({ ...envelope, recipients }, "dropped", { bytes: raw.byteLength, detail: "junk delivery report" });
			return null;
		}

		const results = await Promise.all(recipients.map((recipient) => relay.relay(recipient, raw).catch(() => false)));
		this.#log({ ...envelope, recipients }, results.every(Boolean) ? "relayed" : "failed", { bytes: raw.byteLength });
		return results.every(Boolean) ? null : { code: 451, text: "4.3.0 Delivery report could not be relayed, retry later" };
	}

	async #reportRecipients(collector: ReportCollector, recipients: string[]): Promise<string[]> {
		const candidates = recipients.filter(isReportAddress);
		const accepted = await Promise.all(candidates.map((recipient) => collector.accepts(recipient).catch(() => false)));
		return candidates.filter((_recipient, index) => accepted[index]);
	}

	#log(envelope: InboundEnvelope, result: string, fields: Record<string, string | number | string[]>): void {
		mailLog("smtp.inbound", {
			remote: envelope.remoteAddress,
			helo: envelope.helo,
			tls: envelope.secure ?? false,
			...(this.#source && { via: this.#source }),
			result,
			from: envelope.sender,
			to: envelope.recipients,
			...fields,
		});
	}

	async receive(source: InboundEnvelope, raw: Uint8Array): Promise<SmtpReply> {
		const envelope: InboundEnvelope = { ...source };
		let verdict: MailFilterVerdict | null = null;

		if (this.#filter) {
			verdict = await this.#filter.check(envelope, raw, crypto.randomUUID());

			if (verdict.action !== "accept") {
				this.#log(envelope, verdict.action === "reject" ? "rejected" : "deferred", {
					bytes: raw.byteLength,
					detail: verdict.message,
				});
				return verdict.action === "reject" ? { code: 550, text: `5.7.1 ${verdict.message}` } : { code: 451, text: `4.7.1 ${verdict.message}` };
			}

			envelope.junk = verdict.junk;
			envelope.addedHeaders = verdict.headers;
		}

		const bounces = this.#shared.bounces ? envelope.recipients.filter(isSrsAddress) : [];

		if (bounces.length > 0) {
			const failure = await this.#relayBounces(envelope, bounces, raw);

			if (failure) {
				return failure;
			}

			envelope.recipients = envelope.recipients.filter((recipient) => !isSrsAddress(recipient));

			if (envelope.recipients.length === 0) {
				return { code: 250, text: "2.0.0 Delivery report relayed" };
			}
		}

		const collector = this.#shared.reports;
		const reportRecipients = collector ? await this.#reportRecipients(collector, envelope.recipients) : [];

		if (collector && reportRecipients.length > 0) {
			const results = await Promise.all(reportRecipients.map((recipient) => collector.collect(recipient, raw).catch(() => false)));
			this.#log({ ...envelope, recipients: reportRecipients }, results.every(Boolean) ? "report" : "failed", { bytes: raw.byteLength });

			if (!results.every(Boolean)) {
				return { code: 451, text: "4.3.0 Report could not be stored, retry later" };
			}

			envelope.recipients = envelope.recipients.filter((recipient) => !reportRecipients.includes(recipient));

			if (envelope.recipients.length === 0) {
				return { code: 250, text: "2.0.0 Report received" };
			}
		}

		let assessment: MessageAssessment | undefined;

		if (this.#analyzer) {
			try {
				assessment = await this.#analyzer.assess(envelope, raw, verdict);
			} catch (error) {
				console.error("Message analysis failed", error instanceof Error ? error.message : error);
			}

			if (assessment?.action === "reject") {
				this.#log(envelope, "rejected", { bytes: raw.byteLength, rating: assessment.rating, detail: assessment.message });
				return { code: 550, text: `5.7.1 ${assessment.message}` };
			}
		}

		const result = await this.#delivery.deliver(envelope, raw, assessment);
		const delivered = result.recipients.filter((recipient) => recipient.delivered).length;
		const failures = result.recipients.filter((recipient) => !recipient.delivered);
		const junk = assessment ? envelope.recipients.some((recipient) => assessment.forRecipient(recipient).junk) : envelope.junk === true;
		this.#log(envelope, failures.length === 0 ? (junk ? "junk" : "stored") : delivered > 0 ? "partial" : "failed", {
			id: result.id,
			bytes: raw.byteLength,
			...(assessment && { rating: assessment.rating, ...(assessment.aiReviewed && { ai: "reviewed" }) }),
			...(failures.length > 0 && {
				detail: failures.map((failure) => `${failure.email}: ${failure.reason ?? "unknown"}`).join(", "),
			}),
		});

		if (delivered > 0 && !junk && this.#shared.feedback) {
			await this.#shared.feedback.read(raw).catch((error: unknown) => {
				console.error("Delivery report could not be read", error instanceof Error ? error.message : error);
			});
		}

		if (failures.length === 0) {
			return { code: 250, text: `2.0.0 Queued as ${result.id}` };
		}

		if (delivered > 0) {
			return { code: 451, text: "4.3.0 Some recipients could not be stored, retry later" };
		}

		if (failures.every((recipient) => recipient.reason === "storage-limit")) {
			return { code: 552, text: "5.2.2 Mailbox storage limit reached" };
		}

		if (failures.every((recipient) => recipient.reason === "mailbox-unavailable")) {
			return { code: 550, text: "5.1.1 Mailbox unavailable" };
		}

		return { code: 451, text: "4.3.0 Message could not be stored, retry later" };
	}
}
