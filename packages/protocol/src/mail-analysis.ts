export const MAIL_RATINGS = ["trusted", "neutral", "suspicious", "dangerous"] as const;
export type MailRating = (typeof MAIL_RATINGS)[number];

export const MAIL_AUTH_RESULTS = ["pass", "fail", "none", "unknown"] as const;
export type MailAuthResult = (typeof MAIL_AUTH_RESULTS)[number];

export const MAIL_ANALYSIS_REASONS = [
	"authenticated",
	"authentication-failed",
	"spam-score",
	"high-spam-score",
	"dangerous-attachment",
	"prompt-injection",
	"blocked-sender",
	"allowed-sender",
	"ai-spam",
	"ai-phishing",
	"ai-malware",
	"ai-untrusted",
	"not-scanned",
] as const;
export type MailAnalysisReason = (typeof MAIL_ANALYSIS_REASONS)[number];

export interface MailAiReview {
	model: string;
	spam: number;
	phishing: number;
	malware: number;
	trust: number;
	summary: string;
}

export interface MailAnalysis {
	version: 1;
	rating: MailRating;
	score: number | null;
	auth: { spf: MailAuthResult; dkim: MailAuthResult; dmarc: MailAuthResult };
	reasons: MailAnalysisReason[];
	attachments: string[];
	ai: MailAiReview | null;
}

export const MAX_ANALYSIS_ATTACHMENTS = 20;
export const MAX_ANALYSIS_SUMMARY = 400;

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
	const present = Object.keys(value);
	return present.length === keys.length && present.every((key) => keys.includes(key));
}

function percent(value: unknown): boolean {
	return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100;
}

function plainText(value: unknown, maximum: number): boolean {
	return typeof value === "string" && value.length <= maximum && !/[\0-\x08\x0b-\x1f\x7f]/u.test(value);
}

function validAiReview(value: unknown): value is MailAiReview {
	return (
		record(value) &&
		exactKeys(value, ["model", "spam", "phishing", "malware", "trust", "summary"]) &&
		plainText(value.model, 200) &&
		percent(value.spam) &&
		percent(value.phishing) &&
		percent(value.malware) &&
		percent(value.trust) &&
		plainText(value.summary, MAX_ANALYSIS_SUMMARY)
	);
}

export function validMailAnalysis(value: unknown): value is MailAnalysis {
	if (!record(value) || !exactKeys(value, ["version", "rating", "score", "auth", "reasons", "attachments", "ai"])) {
		return false;
	}

	const auth = value.auth;
	const reasons = value.reasons;
	const attachments = value.attachments;

	return (
		value.version === 1 &&
		MAIL_RATINGS.includes(value.rating as MailRating) &&
		(value.score === null || (typeof value.score === "number" && Number.isFinite(value.score) && Math.abs(value.score) <= 10_000)) &&
		record(auth) &&
		exactKeys(auth, ["spf", "dkim", "dmarc"]) &&
		[auth.spf, auth.dkim, auth.dmarc].every((result) => MAIL_AUTH_RESULTS.includes(result as MailAuthResult)) &&
		Array.isArray(reasons) &&
		reasons.length <= MAIL_ANALYSIS_REASONS.length &&
		new Set(reasons).size === reasons.length &&
		reasons.every((reason) => MAIL_ANALYSIS_REASONS.includes(reason as MailAnalysisReason)) &&
		Array.isArray(attachments) &&
		attachments.length <= MAX_ANALYSIS_ATTACHMENTS &&
		attachments.every((name) => plainText(name, 255) && name.length > 0) &&
		(value.ai === null || validAiReview(value.ai))
	);
}
