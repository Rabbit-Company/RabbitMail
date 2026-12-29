const MISSING_STATUSES = new Set(["5.1.1", "5.1.2", "5.1.3", "5.1.6", "5.1.10", "5.2.1"]);
const MISSING_TEXT =
	/\b(?:no such (?:user|mailbox|recipient|address|account|person)|unknown (?:user|recipient|mailbox|address|account)|user does(?:n't| not) have an? \S+ account|invalid (?:recipient|mailbox|user)|(?:user|mailbox|recipient|address|account)\b[^.;:]{0,40}?\b(?:unknown|not found|does(?:n't| not) exist|not exist|is invalid|disabled|deactivated|no longer (?:exists?|available|valid)))\b/iu;
const ROUTING = /^\S+ (?:does not exist|does not accept mail)$/u;
const REPLY = /^(5\d\d)[ -](?:(\d\.\d{1,3}\.\d{1,3})[ -])?/u;

export function enhancedStatus(detail: string): string | null {
	return REPLY.exec(detail.trim())?.[2] ?? null;
}

export function mailboxMissing(detail: string | null, status?: string | null): boolean {
	const text = (detail ?? "").trim();

	if (text === "Mailbox does not exist" || ROUTING.test(text)) {
		return true;
	}

	const reply = REPLY.exec(text);
	const enhanced = status ?? reply?.[2] ?? null;

	if (!reply && !enhanced) {
		return false;
	}

	if (enhanced) {
		if (!enhanced.startsWith("5.")) {
			return false;
		}

		if (MISSING_STATUSES.has(enhanced)) {
			return true;
		}

		if (enhanced.startsWith("5.7.")) {
			return false;
		}

		if (enhanced === "5.4.1") {
			return /recipient address rejected/iu.test(text);
		}

		if (enhanced === "5.5.0") {
			return /mailbox unavailable/iu.test(text) || MISSING_TEXT.test(text);
		}
	}

	return MISSING_TEXT.test(text);
}
