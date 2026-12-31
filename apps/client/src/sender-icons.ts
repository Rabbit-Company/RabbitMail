import { t } from "./i18n.ts";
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
const ACCOUNT_ICONS_KEY = "rabbitmail.accountIcons";
const ACCOUNT_ICON_TTL = 24 * 60 * 60 * 1000;
const ACCOUNT_ICON_LIMIT = 16;
const BATCH = 50;
const DEFAULTS: SenderIconPreferences = { bimi: true, unverified: true, gravatar: true };

const results = new Map<string, SenderIconResult | null>();
const queued = new Set<string>();
const loading = new Set<string>();
let preferences: SenderIconPreferences | null = null;
let unavailable = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let source: { serverUrl: string; onUpdate: () => void } | null = null;
const accountAddresses = new Set<string>();
const refreshing = new Set<string>();

interface StoredAccountIcons {
	serverUrl: string;
	entries: Record<string, { result: SenderIconResult | null; expires: number }>;
}

function readAccountIcons(serverUrl: string): StoredAccountIcons {
	try {
		const stored = JSON.parse(localStorage.getItem(ACCOUNT_ICONS_KEY) ?? "null") as StoredAccountIcons | null;

		if (stored && stored.serverUrl === serverUrl && stored.entries && typeof stored.entries === "object") {
			return stored;
		}
	} catch {
		return { serverUrl, entries: {} };
	}

	return { serverUrl, entries: {} };
}

function storeAccountIcons(serverUrl: string, addresses: string[]): void {
	const stored = readAccountIcons(serverUrl);
	const now = Date.now();

	for (const address of addresses) {
		if (results.has(address)) {
			stored.entries[address] = { result: results.get(address) ?? null, expires: now + ACCOUNT_ICON_TTL };
		}
	}

	const entries = Object.entries(stored.entries)
		.filter(([, entry]) => entry.expires > now)
		.sort(([, left], [, right]) => right.expires - left.expires)
		.slice(0, ACCOUNT_ICON_LIMIT);

	try {
		localStorage.setItem(ACCOUNT_ICONS_KEY, JSON.stringify({ serverUrl, entries: Object.fromEntries(entries) }));
	} catch {
		return;
	}
}

function forgetAccountIcons(): void {
	try {
		localStorage.removeItem(ACCOUNT_ICONS_KEY);
	} catch {
		return;
	}
}

function loadAccountIcons(serverUrl: string): void {
	const now = Date.now();

	for (const [address, entry] of Object.entries(readAccountIcons(serverUrl).entries)) {
		if (entry.expires > now && normalized(address) === address && !results.has(address)) {
			results.set(address, entry.result ?? null);
			refreshing.add(address);
		}
	}
}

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
		refreshing.clear();
		forgetAccountIcons();
	}
}

export function senderIconsUnavailable(): boolean {
	return unavailable;
}

export function connectSenderIcons(serverUrl: string, onUpdate: () => void): void {
	if (source?.serverUrl !== serverUrl) {
		results.clear();
		queued.clear();
		refreshing.clear();
		unavailable = false;
		loadAccountIcons(serverUrl);
	}

	source = { serverUrl, onUpdate };
}

export function disconnectSenderIcons(): void {
	source = null;
	results.clear();
	queued.clear();
	refreshing.clear();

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

		let changed = false;

		for (const address of batch) {
			const next = icons.find((icon) => icon.address === address) ?? null;
			const before = results.get(address) ?? null;
			changed ||= JSON.stringify(before) !== JSON.stringify(next) && Boolean(before?.bimi || before?.gravatar || next?.bimi || next?.gravatar);
			results.set(address, next);
		}

		const accounts = batch.filter((address) => accountAddresses.has(address));

		if (accounts.length > 0) {
			storeAccountIcons(current.serverUrl, accounts);
		}

		if (changed) {
			current.onUpdate();
		}
	} catch (error) {
		if ((error as { status?: number }).status === 404) {
			unavailable = true;
		}

		for (const address of batch) {
			if (!results.has(address)) {
				results.set(address, null);
			}
		}
	} finally {
		for (const address of batch) {
			loading.delete(address);
		}
	}
}

function lookup(address: string): SenderIconResult | null {
	if (refreshing.has(address) && wanted() && !loading.has(address)) {
		refreshing.delete(address);
		queued.add(address);
		schedule();
	}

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
		return t(
			"RabbitMail did not authenticate this message when it arrived. An earlier server may report DMARC in the message headers, but RabbitMail does not use those headers to verify the sender.",
		);
	}

	if (analysis.rating === "suspicious") {
		return t("This message was rated suspicious.");
	}

	return analysis.auth.dmarc === "pass"
		? t("This message passed DMARC, so it was sent by the domain in the From address.")
		: t("This message did not pass DMARC, so the From address may be forged.");
}

export function accountIcon(address: string): string | null {
	const normalizedAddress = normalized(address);
	const choice = senderIconPreferences();

	if (!normalizedAddress || !(choice.bimi || choice.gravatar)) {
		return null;
	}

	accountAddresses.add(normalizedAddress);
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
				? t("The logo is certified for {domain} by a trusted mark certificate authority.", { domain: bimi.domain })
				: bimi.certificate === "missing"
					? t("{domain} publishes this logo without a mark certificate, so nobody checked that it belongs to them.", { domain: bimi.domain })
					: `${t("The mark certificate of {domain} is not valid.", { domain: bimi.domain })} ${bimi.problem ?? t("It could not be checked")}.`;
		const policy = bimi.enforced
			? t("{domain} enforces DMARC.", { domain: bimi.domain })
			: t("{domain} does not enforce DMARC, so others can send mail in its name.", { domain: bimi.domain });

		if (bimi.certificate === "valid" && bimi.enforced && authenticated) {
			return { image: bimi.image, kind: "verified", heading: t("Verified brand logo"), details: [certificate, policy, check] };
		}

		if (choice.unverified) {
			return {
				image: bimi.image,
				kind: "unverified",
				certified: bimi.certificate === "valid",
				heading: bimi.certificate === "valid" ? t("Certified logo, sender not verified") : t("Unverified brand logo"),
				details: [certificate, policy, check],
			};
		}
	}

	const gravatar = choice.gravatar ? found?.gravatar : null;
	return gravatar
		? {
				image: gravatar.image,
				kind: "gravatar",
				heading: t("Gravatar picture, not a verified logo"),
				details: [
					t("The picture that {address} registered at Gravatar.", { address }),
					t("Anyone can upload any picture there, including a company logo, so it does not prove who the sender is."),
					check,
				],
			}
		: null;
}
