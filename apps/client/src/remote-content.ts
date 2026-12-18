import type { MailMessage } from "./data.ts";

const MAX_TRUSTED_SENDERS = 2000;

function storageKey(owner: string): string {
	return `rabbitmail.trustedSenders.${owner}`;
}

function normalized(address: string): string | null {
	const value = address.trim().toLowerCase();
	return value.length <= 320 && /^[^\s@]+@[^\s@]+$/u.test(value) ? value : null;
}

export function trustedSenders(owner: string): string[] {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(storageKey(owner)) ?? "[]");
		return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === "string" && normalized(value) === value) : [];
	} catch {
		return [];
	}
}

function store(owner: string, senders: string[]): void {
	try {
		if (senders.length === 0) {
			localStorage.removeItem(storageKey(owner));
		} else {
			localStorage.setItem(storageKey(owner), JSON.stringify(senders.slice(0, MAX_TRUSTED_SENDERS)));
		}
	} catch {
		return;
	}
}

export function trustSender(owner: string, address: string): void {
	const sender = normalized(address);

	if (sender) {
		store(owner, [sender, ...trustedSenders(owner).filter((value) => value !== sender)].sort());
	}
}

export function distrustSender(owner: string, address: string): void {
	const sender = normalized(address);

	if (sender) {
		store(
			owner,
			trustedSenders(owner).filter((value) => value !== sender),
		);
	}
}

export function verifiedSender(message: MailMessage): boolean {
	const analysis = message.analysis;
	return Boolean(analysis && analysis.auth.dmarc === "pass" && analysis.rating !== "suspicious" && analysis.rating !== "dangerous");
}

export function trustedMessage(owner: string, message: MailMessage): boolean {
	const sender = normalized(message.senderAddress ?? "");
	return Boolean(sender && verifiedSender(message) && trustedSenders(owner).includes(sender));
}
