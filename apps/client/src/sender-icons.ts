import { fetchSenderIcons, type SenderIconResult } from "./api.ts";
import type { MailMessage } from "./data.ts";

export interface SenderIconPreferences {
	bimi: boolean;
	unverified: boolean;
	gravatar: boolean;
}

export interface SenderIconView {
	image: string;
	kind: "verified" | "unverified" | "gravatar";
	certified?: boolean;
	heading: string;
	details: string[];
}

const PREFERENCES_KEY = "rabbitmail.senderIcons";
const BATCH = 50;
const DEFAULTS: SenderIconPreferences = { bimi: true, unverified: true, gravatar: true };

const results = new Map<string, SenderIconResult | null>();
const queued = new Set<string>();
const loading = new Set<string>();
let preferences: SenderIconPreferences | null = null;
let unavailable = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let source: { serverUrl: string; onUpdate: () => void } | null = null;

function normalized(address: string | undefined): string | null {
	const value = (address ?? "").trim().toLowerCase();
	return value.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value) ? value : null;
}

export function senderIconPreferences(): SenderIconPreferences {
	if (preferences) {
		return preferences;
	}

	try {
		const stored = JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? "{}") as Partial<Record<keyof SenderIconPreferences, unknown>>;
		preferences = {
			bimi: typeof stored.bimi === "boolean" ? stored.bimi : DEFAULTS.bimi,
			unverified: typeof stored.unverified === "boolean" ? stored.unverified : DEFAULTS.unverified,
			gravatar: typeof stored.gravatar === "boolean" ? stored.gravatar : DEFAULTS.gravatar,
		};
	} catch {
		preferences = { ...DEFAULTS };
	}

	return preferences;
}

export function setSenderIconPreference(name: keyof SenderIconPreferences, value: boolean): void {
	const previous = senderIconPreferences();
	preferences = { ...previous, [name]: value };

	try {
		localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
	} catch {
		return;
	}

	if ((name === "bimi" || name === "gravatar") && value && !previous[name]) {
		results.clear();
	}
}

export function senderIconsUnavailable(): boolean {
	return unavailable;
}

export function connectSenderIcons(serverUrl: string, onUpdate: () => void): void {
	if (source?.serverUrl !== serverUrl) {
		results.clear();
		queued.clear();
		unavailable = false;
	}

	source = { serverUrl, onUpdate };
}

export function showSampleSenderIcons(icons: SenderIconResult[]): void {
	disconnectSenderIcons();

	for (const icon of icons) {
		results.set(icon.address, icon);
	}
}

export function disconnectSenderIcons(): void {
	source = null;
	results.clear();
	queued.clear();

	if (timer) {
		clearTimeout(timer);
		timer = null;
	}
}

function wanted(): boolean {
	const choice = senderIconPreferences();
	return Boolean(source) && !unavailable && (choice.bimi || choice.gravatar);
}

function schedule(): void {
	if (!timer) {
		timer = setTimeout(() => {
			timer = null;
			void flush();
		}, 60);
	}
}

async function flush(): Promise<void> {
	const current = source;

	if (!current || !wanted()) {
		queued.clear();
		return;
	}

	const choice = senderIconPreferences();
	const batch = [...queued].slice(0, BATCH);

	for (const address of batch) {
		queued.delete(address);
		loading.add(address);
	}

	if (queued.size > 0) {
		schedule();
	}

	try {
		const icons = await fetchSenderIcons(current.serverUrl, batch, choice.bimi, choice.gravatar);

		if (source !== current) {
			return;
		}

		for (const address of batch) {
			results.set(address, icons.find((icon) => icon.address === address) ?? null);
		}

		if (icons.some((icon) => icon.bimi || icon.gravatar)) {
			current.onUpdate();
		}
	} catch (error) {
		if ((error as { status?: number }).status === 404) {
			unavailable = true;
		}

		for (const address of batch) {
			results.set(address, null);
		}
	} finally {
		for (const address of batch) {
			loading.delete(address);
		}
	}
}

function lookup(address: string): SenderIconResult | null {
	if (results.has(address)) {
		return results.get(address) ?? null;
	}

	if (wanted() && !loading.has(address) && !queued.has(address)) {
		queued.add(address);
		schedule();
	}

	return null;
}

function messageCheck(message: MailMessage): string {
	const analysis = message.analysis;

	if (!analysis) {
		return "RabbitMail did not authenticate this message when it arrived. An earlier server may report DMARC in the message headers, but RabbitMail does not use those headers to verify the sender.";
	}

	if (analysis.rating === "suspicious") {
		return "This message was rated suspicious.";
	}

	return analysis.auth.dmarc === "pass"
		? "This message passed DMARC, so it was sent by the domain in the From address."
		: "This message did not pass DMARC, so the From address may be forged.";
}

export function accountIcon(address: string): string | null {
	const normalizedAddress = normalized(address);
	const choice = senderIconPreferences();

	if (!normalizedAddress || !(choice.bimi || choice.gravatar)) {
		return null;
	}

	const found = lookup(normalizedAddress);
	const bimi = choice.bimi && found?.bimi && (found.bimi.certificate === "valid" || choice.unverified) ? found.bimi.image : null;
	return bimi ?? (choice.gravatar ? (found?.gravatar?.image ?? null) : null);
}

export function senderIcon(message: MailMessage): SenderIconView | null {
	const address = normalized(message.senderAddress);
	const choice = senderIconPreferences();
	const rating = message.analysis?.rating;

	if (!address || rating === "dangerous" || !(choice.bimi || choice.gravatar)) {
		return null;
	}

	const found = lookup(address);
	const bimi = choice.bimi ? found?.bimi : null;
	const check = messageCheck(message);

	if (bimi) {
		const authenticated = message.analysis?.auth.dmarc === "pass" && rating !== "suspicious";
		const certificate =
			bimi.certificate === "valid"
				? `The logo is certified for ${bimi.domain} by a trusted mark certificate authority.`
				: bimi.certificate === "missing"
					? `${bimi.domain} publishes this logo without a mark certificate, so nobody checked that it belongs to them.`
					: `The mark certificate of ${bimi.domain} is not valid. ${bimi.problem ?? "It could not be checked"}.`;
		const policy = bimi.enforced ? `${bimi.domain} enforces DMARC.` : `${bimi.domain} does not enforce DMARC, so others can send mail in its name.`;

		if (bimi.certificate === "valid" && bimi.enforced && authenticated) {
			return { image: bimi.image, kind: "verified", heading: "Verified brand logo", details: [certificate, policy, check] };
		}

		if (choice.unverified) {
			return {
				image: bimi.image,
				kind: "unverified",
				certified: bimi.certificate === "valid",
				heading: bimi.certificate === "valid" ? "Certified logo, sender not verified" : "Unverified brand logo",
				details: [certificate, policy, check],
			};
		}
	}

	const gravatar = choice.gravatar ? found?.gravatar : null;
	return gravatar
		? {
				image: gravatar.image,
				kind: "gravatar",
				heading: "Gravatar picture, not a verified logo",
				details: [
					`The picture that ${address} registered at Gravatar.`,
					"Anyone can upload any picture there, including a company logo, so it does not prove who the sender is.",
					check,
				],
			}
		: null;
}
