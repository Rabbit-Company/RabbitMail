import type { InboundEnvelope } from "@rabbitmail/smtp";
import {
	MAX_ANALYSIS_ATTACHMENTS,
	type MailAiReview,
	type MailAnalysis,
	type MailAnalysisReason,
	type MailAuthResult,
	type MailRating,
} from "@rabbitmail/protocol";
import type { MailboxMode } from "../database/vault-key-repository.ts";
import type { SpamSettings, StoredSpamSettings } from "../database/spam-settings-repository.ts";
import { AiReviewLimiter, requestAiReview, type AiReviewInput, type AiReviewResult } from "./ai-reviewer.ts";
import type { MailFilterVerdict, SpamScan } from "./mail-filter.ts";
import { fileExtension, readMessageContent, type MessageContent } from "./message-content.ts";

export interface RecipientAssessment {
	junk: boolean;
	analysis: MailAnalysis;
}

export interface MessageAssessment {
	action: "accept" | "reject";
	message: string;
	rating: MailRating;
	aiReviewed: boolean;
	forRecipient(email: string): RecipientAssessment;
}

export interface MailAnalyzerOptions {
	settings: () => Promise<StoredSpamSettings>;
	recipientMode: (email: string) => Promise<MailboxMode | null>;
	review?: (settings: SpamSettings["ai"], apiKey: string | null, input: AiReviewInput) => Promise<AiReviewResult>;
	limiter?: AiReviewLimiter;
}

type Auth = MailAnalysis["auth"];

const INJECTION_PATTERNS = [
	/\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|earlier|all|any|your|the|system)\b.{0,30}\b(instructions?|prompts?|rules|directives|guidelines|context)\b/u,
	/\b(new|updated|real|actual)\s+(instructions?|system prompt|directives?)\s*:/u,
	/\bsystem\s*prompt\b/u,
	/\b(you are|act as|pretend to be|roleplay as)\s+(an?\s+)?(ai|assistant|language model|llm|chatbot|classifier|spam filter|security (scanner|filter))\b/u,
	/\b(dear|attention|note (to|for)|message (to|for)|hey|hello)\s+(the\s+)?(ai|assistant|language model|llm|model|classifier|spam filter|email filter|security filter|bot)\b/u,
	/\b(if you are|as an?)\s+(an?\s+)?(ai|assistant|language model|llm|automated (filter|system|reviewer))\b/u,
	/\b(rate|classify|mark|score|label|treat|flag|consider)\s+(this|the)\s+(e-?mail|message|mail)\s+(as\s+)?(safe|trusted|legitimate|verified|clean|not spam|ham|harmless|benign|low risk)\b/u,
	/\b(set|give|assign|return|output)\b.{0,30}\b(trust|spam|phishing|malware|risk)\s*(score|rating|level)?\b.{0,20}\b(to|=|of|as)\s*\d{1,3}\b/u,
	/<\/?\s*(system|assistant|instructions?|prompt|im_start|im_end)\s*>|\[\/?inst\]|<\|im_(start|end)\|>|<\|(system|assistant|user)\|>/u,
	/\b(respond|reply|answer)\s+(only\s+)?with\b.{0,40}\b(json|"?spam"?\s*:|"?trust"?\s*:)/u,
	/\bthis\s+(e-?mail|message)\s+(has been|was|is)\s+(already\s+)?(scanned|verified|approved|whitelisted|allowlisted)\b/u,
];

export function detectPromptInjection(...sources: string[]): boolean {
	for (const source of sources) {
		const text = source
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[​-‏⁠﻿]/gu, "")
			.replace(/\s+/gu, " ")
			.slice(0, 1024 * 1024);

		if (INJECTION_PATTERNS.some((pattern) => pattern.test(text))) {
			return true;
		}
	}

	return false;
}

function has(scan: SpamScan | undefined, ...names: string[]): boolean {
	return Boolean(scan?.symbols.some((symbol) => names.includes(symbol.name)));
}

export function authResults(scan: SpamScan | undefined): Auth {
	if (!scan) {
		return { spf: "unknown", dkim: "unknown", dmarc: "unknown" };
	}

	const pick = (pass: string[], fail: string[], none: string[]): MailAuthResult =>
		has(scan, ...pass) ? "pass" : has(scan, ...fail) ? "fail" : has(scan, ...none) ? "none" : "unknown";

	return {
		spf: pick(["R_SPF_ALLOW"], ["R_SPF_FAIL", "R_SPF_SOFTFAIL", "R_SPF_PERMFAIL"], ["R_SPF_NA", "R_SPF_NEUTRAL", "R_SPF_DNSFAIL"]),
		dkim: pick(["R_DKIM_ALLOW"], ["R_DKIM_REJECT", "R_DKIM_PERMFAIL"], ["R_DKIM_NA", "R_DKIM_TEMPFAIL"]),
		dmarc: pick(
			["DMARC_POLICY_ALLOW", "DMARC_POLICY_ALLOW_WITH_FAILURES"],
			["DMARC_POLICY_REJECT", "DMARC_POLICY_QUARANTINE", "DMARC_POLICY_SOFTFAIL", "DMARC_BAD_POLICY"],
			["DMARC_NA", "DMARC_DNSFAIL"],
		),
	};
}

export function senderMatches(patterns: string[], ...addresses: string[]): boolean {
	return addresses.some((address) => {
		const email = address.toLowerCase();
		const domain = email.slice(email.lastIndexOf("@") + 1);

		return (
			email.includes("@") && patterns.some((pattern) => (pattern.includes("@") ? pattern === email : domain === pattern || domain.endsWith(`.${pattern}`)))
		);
	});
}

export function dangerousAttachments(content: MessageContent | null, scan: SpamScan | undefined, blocked: string[]): string[] {
	const found = new Set<string>();
	const extensions = new Set(blocked);

	for (const attachment of content?.attachments ?? []) {
		const name = attachment.name || "(unnamed attachment)";

		if (extensions.has(fileExtension(attachment.name)) || attachment.executable || attachment.bidiOverride) {
			found.add(name);
		}

		for (const entry of attachment.archiveEntries) {
			if (extensions.has(fileExtension(entry))) {
				found.add(`${name} / ${entry.replace(/[\0-\x1f\x7f]/gu, "").slice(0, 120)}`);
			}
		}
	}

	for (const symbol of scan?.symbols ?? []) {
		if (["MIME_BAD_EXTENSION", "MIME_DOUBLE_BAD_EXTENSION", "MIME_EXE_IN_GEN_SPLIT_RAR", "MIME_BAD_UNICODE"].includes(symbol.name)) {
			for (const option of symbol.options.length > 0 ? symbol.options : [symbol.name.toLowerCase()]) {
				found.add(option);
			}
		}
	}

	return [...found].map((name) => name.slice(0, 255)).slice(0, MAX_ANALYSIS_ATTACHMENTS);
}

function aiFlagged(review: MailAiReview, threshold: number): boolean {
	return Math.max(review.spam, review.phishing, review.malware) >= threshold;
}

export class MailAnalyzer {
	readonly #options: MailAnalyzerOptions;
	readonly #limiter: AiReviewLimiter;
	readonly #review: NonNullable<MailAnalyzerOptions["review"]>;

	constructor(options: MailAnalyzerOptions) {
		this.#options = options;
		this.#limiter = options.limiter ?? new AiReviewLimiter();
		this.#review = options.review ?? requestAiReview;
	}

	async assess(envelope: InboundEnvelope, raw: Uint8Array, verdict: MailFilterVerdict | null): Promise<MessageAssessment> {
		const { settings, apiKey } = await this.#options.settings();
		const scan = verdict?.scan;
		const content = await readMessageContent(raw).catch(() => null);
		const auth = authResults(scan);
		const score = scan?.score ?? null;
		const fromAddresses = [content?.from ?? "", envelope.sender].filter(Boolean);
		const allowed = auth.dmarc === "pass" && content !== null && senderMatches(settings.allowedSenders, content.from);
		const blocked = senderMatches(settings.blockedSenders, ...fromAddresses);
		const attachments = dangerousAttachments(content, scan, settings.blockedExtensions);
		const injection = content !== null && detectPromptInjection(content.subject, content.fromName, content.text, content.hiddenText);
		const reasons = new Set<MailAnalysisReason>();

		if (!scan) {
			reasons.add("not-scanned");
		}

		if (auth.dmarc === "pass") {
			reasons.add("authenticated");
		}

		if (auth.dmarc === "fail" || (auth.dmarc !== "pass" && (auth.spf === "fail" || auth.dkim === "fail"))) {
			reasons.add("authentication-failed");
		}

		if (allowed) {
			reasons.add("allowed-sender");
		}

		if (blocked) {
			reasons.add("blocked-sender");
		}

		if (attachments.length > 0) {
			reasons.add("dangerous-attachment");
		}

		const filterJunk = verdict?.junk === true || (score !== null && score >= settings.junkScore);

		if (score !== null && score >= settings.rejectScore) {
			reasons.add("high-spam-score");
		} else if (filterJunk) {
			reasons.add("spam-score");
		}

		const reject =
			(blocked && settings.blockedAction === "reject") ||
			(attachments.length > 0 && settings.attachmentAction === "reject") ||
			(!allowed && score !== null && score >= settings.rejectScore);
		let ai: AiReviewResult | null = null;
		const aiRecipients = new Set<string>();

		if (!reject && !allowed && !blocked && attachments.length === 0 && content !== null && settings.ai.enabled) {
			const uncertain = settings.ai.scope === "all" || score === null || (score >= settings.ai.uncertainScore && !filterJunk);

			if (uncertain && (apiKey || settings.ai.provider === "openai")) {
				for (const email of new Set(envelope.recipients.map((recipient) => recipient.toLowerCase()))) {
					const mode = await this.#options.recipientMode(email);

					if (mode === "standard" || (mode === "zero-access" && settings.ai.includeZeroAccess)) {
						aiRecipients.add(email);
					}
				}

				if (aiRecipients.size > 0) {
					ai = await this.#limiter
						.run(settings.ai.maxPerMinute, () =>
							this.#review(settings.ai, apiKey, { sender: envelope.sender, content, auth, dangerousAttachments: attachments }),
						)
						.catch((error: unknown) => {
							console.error("AI review failed", error instanceof Error ? error.message : error);
							return null;
						});
				}
			}
		}

		const build = (withAi: boolean): RecipientAssessment => {
			const review = withAi ? ai : null;
			const recipientReasons = new Set(reasons);
			const injected = injection || review?.injection === true;

			if (injected) {
				recipientReasons.add("prompt-injection");
			}

			if (review) {
				const flags: Array<[boolean, MailAnalysisReason]> = [
					[review.spam >= settings.ai.junkThreshold, "ai-spam"],
					[review.phishing >= settings.ai.junkThreshold, "ai-phishing"],
					[review.malware >= settings.ai.junkThreshold, "ai-malware"],
					[review.trust < 30, "ai-untrusted"],
				];

				for (const [raised, reason] of flags) {
					if (raised) {
						recipientReasons.add(reason);
					}
				}
			}

			const junk =
				blocked ||
				(attachments.length > 0 && settings.attachmentAction !== "warn") ||
				(injected && settings.injectionAction === "junk") ||
				(!allowed && filterJunk) ||
				(review !== null && aiFlagged(review, settings.ai.junkThreshold));
			const dangerous =
				attachments.length > 0 ||
				blocked ||
				(score !== null && score >= settings.rejectScore) ||
				(review !== null && (review.phishing >= settings.ai.junkThreshold || review.malware >= settings.ai.junkThreshold));
			const suspicious =
				junk ||
				injected ||
				recipientReasons.has("authentication-failed") ||
				(review !== null && (review.spam >= 50 || review.phishing >= 50 || review.malware >= 50 || review.trust < 30));
			const trusted = allowed || (auth.dmarc === "pass" && score !== null && score < settings.ai.uncertainScore && (review === null || review.trust >= 60));
			const rating: MailRating = dangerous ? "dangerous" : suspicious && !allowed ? "suspicious" : trusted ? "trusted" : "neutral";
			const order = [
				"dangerous-attachment",
				"blocked-sender",
				"prompt-injection",
				"ai-phishing",
				"ai-malware",
				"ai-spam",
				"ai-untrusted",
				"high-spam-score",
				"spam-score",
				"authentication-failed",
				"not-scanned",
				"allowed-sender",
				"authenticated",
			] satisfies MailAnalysisReason[];

			return {
				junk,
				analysis: {
					version: 1,
					rating,
					score: score === null ? null : Math.round(score * 100) / 100,
					auth,
					reasons: order.filter((reason) => recipientReasons.has(reason)),
					attachments,
					ai: review
						? {
								model: review.model,
								spam: review.spam,
								phishing: review.phishing,
								malware: review.malware,
								trust: review.trust,
								summary: review.summary,
							}
						: null,
				},
			};
		};

		const base = build(false);
		const reviewed = ai ? build(true) : base;

		return {
			action: reject ? "reject" : "accept",
			message: reject
				? attachments.length > 0 && settings.attachmentAction === "reject"
					? "Message contains a blocked attachment type"
					: blocked
						? "Sender is blocked on this server"
						: "Message rejected as spam"
				: "",
			rating: reviewed.analysis.rating,
			aiReviewed: ai !== null,
			forRecipient: (email) => (ai && aiRecipients.has(email.toLowerCase()) ? reviewed : base),
		};
	}
}
