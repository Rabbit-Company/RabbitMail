import { hasSecret, readKey, summarize } from "@rabbitmail/openpgp";
import type { EncryptedVaultObject } from "@rabbitmail/protocol";
import { API_KEY_SCOPE_ORDER } from "./api.ts";
import type {
	ApiKey,
	AppPassword,
	AutoReplySettings,
	DomainMailbox,
	DomainMailboxInvitation,
	DomainSharedMailbox,
	ImportState,
	LicenseEntitlements,
	ManagedDomain,
	PrivateAlias,
	PublishedKey,
	SignInHistory,
	SignInPasskey,
	VaultObjectRecord,
	Webhook,
} from "./api.ts";
import { body, failure, json, on, type Context, type DemoAccount } from "./demo-http.ts";

export interface DemoDomain {
	domain: ManagedDomain;
	mailboxes: DomainMailbox[];
	invitations: DomainMailboxInvitation[];
	shared: DomainSharedMailbox[];
}

export interface DemoImport {
	job: NonNullable<ImportState["import"]>;
	startedAt: number;
	stopped: boolean;
	delivered: boolean;
}

export interface DemoSettings {
	twoFactor: { enabled: boolean; secret: string | null; codes: string[] };
	passkeys: SignInPasskey[];
	appPasswords: AppPassword[];
	apiKeys: ApiKey[];
	webhooks: Webhook[];
	aliases: PrivateAlias[];
	forwarding: { target: string; verified: boolean; updatedAt: string; code: string } | null;
	autoReply: AutoReplySettings | null;
	imported: DemoImport | null;
	published: Array<PublishedKey & { key: string }>;
	objects: Record<string, { record: VaultObjectRecord; object: EncryptedVaultObject }>;
	domains: DemoDomain[];
	entitlements: LicenseEntitlements;
}

const DAY = 24 * 60 * 60_000;
const GIB = 1024 * 1024 * 1024;
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const LOCAL_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const IMPORT_FOLDERS = [
	{ source: "INBOX", target: "INBOX", total: 3 },
	{ source: "Sent Items", target: "Sent", total: 1 },
];
const IMPORT_SECONDS = 9;
const ALIAS_LIMIT = 20;

function iso(offset: number): string {
	return new Date(Date.now() + offset).toISOString();
}

function pick(alphabet: string, length: number): string {
	const limit = 256 - (256 % alphabet.length);
	const characters: string[] = [];

	while (characters.length < length) {
		for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
			if (byte < limit && characters.length < length) characters.push(alphabet[byte % alphabet.length]!);
		}
	}

	return characters.join("");
}

function secretToken(prefix: string): string {
	return `${prefix}_${pick(LOCAL_ALPHABET + "ABCDEFGHIJKLMNOPQRSTUVWXYZ", 40)}`;
}

function recoveryCodes(): string[] {
	return Array.from({ length: 10 }, () => {
		const code = pick(RECOVERY_ALPHABET, 12);
		return [0, 4, 8].map((start) => code.slice(start, start + 4)).join("-");
	});
}

function base32Decode(value: string): Uint8Array<ArrayBuffer> {
	const bits = [...value.replace(/=+$/u, "").toUpperCase()].map((character) => BASE32.indexOf(character).toString(2).padStart(5, "0")).join("");
	const bytes = new Uint8Array(Math.floor(bits.length / 8));
	for (let index = 0; index < bytes.length; index += 1) bytes[index] = parseInt(bits.slice(index * 8, index * 8 + 8), 2);
	return bytes;
}

async function totp(secret: string, step: number): Promise<string> {
	const key = await crypto.subtle.importKey("raw", base32Decode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
	const counter = new Uint8Array(8);
	new DataView(counter.buffer).setBigUint64(0, BigInt(step), false);
	const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter));
	const offset = digest[digest.length - 1]! & 0x0f;
	const value = (new DataView(digest.buffer).getUint32(offset, false) & 0x7fffffff) % 1_000_000;
	return String(value).padStart(6, "0");
}

async function validCode(settings: DemoSettings, code: unknown): Promise<boolean> {
	const value = typeof code === "string" ? code.replace(/\s/gu, "").toLowerCase() : "";

	if (!value) {
		return false;
	}

	const recovery = settings.twoFactor.codes.indexOf(value);

	if (recovery !== -1) {
		settings.twoFactor.codes.splice(recovery, 1);
		return true;
	}

	if (!settings.twoFactor.secret || !/^\d{6}$/u.test(value)) {
		return false;
	}

	const step = Math.floor(Date.now() / 30_000);

	for (const drift of [-1, 0, 1]) {
		if ((await totp(settings.twoFactor.secret, step + drift)) === value) return true;
	}

	return false;
}

function alias(address: string, createdAt: string, received: number, refused: number, enabled = true): PrivateAlias {
	return { address, createdAt, createdBy: "user", enabled, note: null, received, refused, lastReceivedAt: received > 0 ? iso(-2 * 60 * 60_000) : null };
}

function workDomain(account: DemoAccount, supportEmail: string): DemoDomain {
	const id = "d0c0ffee-0000-4000-8000-00000000c0de";
	const created = iso(-380 * DAY);
	const mailbox = (email: string, manager: boolean, used: number, sent: number, enabled = true): DomainMailbox => ({
		id: crypto.randomUUID(),
		email,
		createdAt: created,
		manager,
		enabled,
		storageLimitBytes: manager ? null : 5 * GIB,
		monthlySendLimit: manager ? null : 2000,
		storageUsedBytes: used,
		sentThisMonth: sent,
	});
	return {
		domain: {
			id,
			name: "copperlane.example",
			verifiedAt: created,
			maxAccounts: 25,
			storageLimitBytes: 100 * GIB,
			monthlySendLimit: 50_000,
			createdAt: created,
		},
		mailboxes: [
			{ ...mailbox(account.email, true, 2.4 * GIB, 312), id: account.id },
			mailbox("jon@copperlane.example", false, 1.1 * GIB, 148),
			mailbox("team@copperlane.example", false, 0.3 * GIB, 12),
			mailbox("intern@copperlane.example", false, 0.05 * GIB, 0, false),
		],
		invitations: [
			{
				id: crypto.randomUUID(),
				domainId: id,
				email: "lena@copperlane.example",
				expiresAt: iso(5 * DAY),
				usedBy: null,
				usedAt: null,
				revokedAt: null,
				createdBy: account.email,
				createdAt: iso(-2 * DAY),
				storageLimitBytes: 5 * GIB,
				monthlySendLimit: 2000,
			},
		],
		shared: [
			{
				id: "6f1c1a52-8d3e-4b71-9a52-0c41d6a1b003",
				email: supportEmail,
				displayName: "Copperlane Support",
				showMemberName: true,
				members: [
					{ id: crypto.randomUUID(), email: account.email, displayName: account.displayName, role: "reply" },
					{ id: crypto.randomUUID(), email: "jon@copperlane.example", displayName: "Jon Bell", role: "manage" },
				],
			},
		],
	};
}

export function seedSettings(account: DemoAccount, supportEmail: string): DemoSettings {
	const personal = account.slot === "demomila01";
	const work = account.slot === "demomila02";
	const domain = account.email.split("@")[1] ?? "example.com";
	return {
		twoFactor: personal ? { enabled: true, secret: null, codes: recoveryCodes().slice(0, 8) } : { enabled: false, secret: null, codes: [] },
		passkeys: personal
			? [
					{
						id: crypto.randomUUID(),
						credentialId: pick(LOCAL_ALPHABET, 22),
						label: "Laptop fingerprint reader",
						rpId: "demo.rabbitmail.invalid",
						backedUp: true,
						createdAt: iso(-90 * DAY),
						lastUsedAt: iso(-1 * DAY),
					},
				]
			: [],
		appPasswords: personal
			? [{ id: crypto.randomUUID(), label: "Thunderbird on the laptop", createdAt: iso(-120 * DAY), lastUsedAt: iso(-2 * 60 * 60_000) }]
			: work
				? [{ id: crypto.randomUUID(), label: "Phone mail app", createdAt: iso(-60 * DAY), lastUsedAt: iso(-30 * 60_000) }]
				: [],
		apiKeys: work
			? [
					{
						id: crypto.randomUUID(),
						label: "Website contact form",
						scopes: ["send"],
						allowedAddresses: ["203.0.113.7"],
						createdAt: iso(-40 * DAY),
						expiresAt: iso(50 * DAY),
						expired: false,
						lastUsedAt: iso(-5 * 60 * 60_000),
						lastUsedAddress: "203.0.113.7",
					},
				]
			: [],
		webhooks: work
			? [
					{
						id: crypto.randomUUID(),
						url: "https://hooks.copperlane.example/mail",
						events: ["delivery"],
						createdAt: iso(-40 * DAY),
						lastAttemptAt: iso(-5 * 60 * 60_000),
						lastResult: "200",
					},
				]
			: [],
		aliases: personal
			? [
					alias(`shop.k3x9qa@${domain}`, iso(-200 * DAY), 37, 0),
					alias(`news.p2m7wd@${domain}`, iso(-150 * DAY), 112, 4),
					alias(`h7d2kq9xwm@${domain}`, iso(-30 * DAY), 0, 19, false),
				]
			: work
				? [alias(`events.r8t2vn@${domain}`, iso(-80 * DAY), 9, 0)]
				: [],
		forwarding: null,
		autoReply: null,
		imported: null,
		published: [],
		objects: {},
		domains: work ? [workDomain(account, supportEmail)] : [],
		entitlements: work
			? {
					scope: "domain",
					domainId: "d0c0ffee-0000-4000-8000-00000000c0de",
					activeStorageBytes: 100 * GIB,
					storageGrants: [{ bytes: 100 * GIB, expiresAt: iso(240 * DAY) }],
					sendCreditsTotal: 50_000,
					sendCreditsUsed: 472,
					sendCreditsRemaining: 49_528,
				}
			: {
					scope: "account",
					domainId: null,
					activeStorageBytes: 5 * GIB,
					storageGrants: [{ bytes: 5 * GIB, expiresAt: iso(300 * DAY) }],
					sendCreditsTotal: 1000,
					sendCreditsUsed: 86,
					sendCreditsRemaining: 914,
				},
	};
}

function signIns(account: DemoAccount): SignInHistory {
	const days = Array.from({ length: 7 }, (_, index) => ({
		day: new Date(Date.now() - (6 - index) * DAY).toISOString().slice(0, 10),
		attempts: [0, 2, 0, 0, 5, 1, 0][index]!,
	}));
	return {
		retentionDays: 30,
		devices: [
			{ id: "web", kind: "web", label: "Chrome on Linux", protocols: ["web"], address: "203.0.113.24", firstAt: iso(-60 * DAY), lastAt: iso(0), current: true },
			{
				id: "android",
				kind: "app",
				label: "RabbitMail for Android",
				protocols: ["web"],
				address: "198.51.100.61",
				firstAt: iso(-45 * DAY),
				lastAt: iso(-3 * 60 * 60_000),
				current: false,
			},
			{
				id: "thunderbird",
				kind: "app",
				label: account.slot === "demomila02" ? "Phone mail app" : "Thunderbird on the laptop",
				protocols: ["imap", "smtp", "caldav", "carddav"],
				address: "203.0.113.24",
				firstAt: iso(-120 * DAY),
				lastAt: iso(-2 * 60 * 60_000),
				current: false,
			},
		],
		failures: {
			attempts: 8,
			lastAt: iso(-1 * DAY - 4 * 60 * 60_000),
			address: "192.0.2.77",
			days,
			protocols: [
				{ protocol: "imap", attempts: 6 },
				{ protocol: "web", attempts: 2 },
			],
		},
	};
}

function settings(context: Context): DemoSettings {
	return context.account.settings;
}

function aliasState(context: Context, created?: PrivateAlias): Response {
	const domain = context.account.email.split("@")[1] ?? "example.com";
	return json({ aliases: settings(context).aliases, domains: [domain], limit: ALIAS_LIMIT, ...(created && { created }) }, created ? 201 : 200);
}

function rulesState(context: Context): Response {
	const current = settings(context);
	return json({
		addresses: [context.account.email, ...current.aliases.filter((item) => item.enabled).map((item) => item.address)],
		available: true,
		forwarding: current.forwarding
			? { target: current.forwarding.target, verified: current.forwarding.verified, updatedAt: current.forwarding.updatedAt }
			: null,
		autoReply: current.autoReply,
	});
}

function importView(context: Context): ImportState {
	const imported = settings(context).imported;

	if (!imported) {
		return { import: null, folders: [], progress: null };
	}

	const elapsed = imported.stopped ? IMPORT_SECONDS : Math.min(IMPORT_SECONDS, (Date.now() - imported.startedAt) / 1000);
	const total = IMPORT_FOLDERS.reduce((sum, folder) => sum + folder.total, 0);
	const done = elapsed < 2 ? 0 : Math.min(total, Math.round(((elapsed - 2) / (IMPORT_SECONDS - 2)) * total));
	let left = done;
	const folders = IMPORT_FOLDERS.map((folder) => {
		const imported = Math.min(folder.total, left);
		left -= imported;
		return { source: folder.source, target: folder.target, total: folder.total, imported, skipped: 0 };
	});
	const finished = elapsed >= IMPORT_SECONDS || imported.stopped;
	const current = folders.findIndex((folder) => folder.imported < folder.total);
	return {
		import: {
			...imported.job,
			lastStatus: finished ? (imported.stopped ? "failed" : "done") : "running",
			lastFinishedAt: finished ? new Date(imported.startedAt + IMPORT_SECONDS * 1000).toISOString() : null,
			lastError: imported.stopped ? "The import was stopped" : null,
		},
		folders,
		progress: finished
			? null
			: {
					phase: elapsed < 2 ? "connecting" : "importing",
					folder: folders[Math.max(0, current)]?.source ?? "INBOX",
					folderIndex: Math.max(0, current) + 1,
					folderCount: folders.length,
					done,
					total,
					imported: done,
					skipped: 0,
					flagsUpdated: 0,
					error: null,
				},
	};
}

function domainOf(context: Context): DemoDomain | null {
	return settings(context).domains.find((item) => item.domain.id === context.params.domain) ?? null;
}

function dnsGuide(domain: DemoDomain) {
	const name = domain.domain.name;
	return {
		ownershipVerified: domain.domain.verifiedAt !== null,
		nativeMailAvailable: true,
		records: [
			{ type: "TXT", host: `_rabbitmail.${name}`, value: "rabbitmail-verification=7f3c9a1e5b", purpose: "Proves control of the domain", phase: "verification" },
			{ type: "MX", host: name, value: "mail.rabbitmail.example", priority: 10, purpose: "Routes inbound mail to RabbitMail Server", phase: "native-mail" },
			{ type: "TXT", host: name, value: "v=spf1 mx -all", purpose: "Lists the servers allowed to send mail for this domain", phase: "native-mail" },
			{
				type: "TXT",
				host: `default._domainkey.${name}`,
				value: "v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
				purpose: "Publishes the key that signs outgoing mail",
				phase: "native-mail",
			},
			{
				type: "TXT",
				host: `_dmarc.${name}`,
				value: "v=DMARC1; p=reject; rua=mailto:dmarc@rabbitmail.example",
				purpose: "Asks receivers to refuse mail that pretends to come from this domain and to send daily reports to RabbitMail",
				phase: "native-mail",
			},
			{ type: "CNAME", host: `mta-sts.${name}`, value: "mail.rabbitmail.example", purpose: "Serves the MTA-STS policy over HTTPS", phase: "extras" },
			{
				type: "TXT",
				host: `_mta-sts.${name}`,
				value: "v=STSv1; id=20261201",
				purpose: "Tells other servers to deliver only over verified TLS",
				phase: "extras",
			},
			{
				type: "CNAME",
				host: `autoconfig.${name}`,
				value: "mail.rabbitmail.example",
				purpose: "Lets Thunderbird and other mail apps find their settings",
				phase: "extras",
			},
			{
				type: "SRV",
				host: `_autodiscover._tcp.${name}`,
				value: "0 443 mail.rabbitmail.example",
				priority: 0,
				purpose: "Lets Outlook find its settings",
				phase: "extras",
			},
		],
	};
}

function sharedMailbox(context: Context): DomainSharedMailbox | null {
	return domainOf(context)?.shared.find((item) => item.id === context.params.shared) ?? null;
}

const noServer = "The demo does not contact other servers. Sign in to a RabbitMail Server to use this.";

on("PUT", "/api/v1/auth/profile", async (context) => {
	const name = (await body(context))?.displayName;
	if (typeof name !== "string" || name.length > 100) return failure(400, "Send a display name of up to 100 characters");
	context.account.displayName = name.trim();
	return json({ account: context.me() });
});

on("GET", "/api/v1/auth/sign-ins", (context) => json({ signIns: signIns(context.account) }));

on("PUT", "/api/v1/auth/password", async (context) => {
	const value = await body(context);
	if (typeof value?.currentPassword !== "string" || !value.currentPassword) return failure(400, "Enter your current password");
	if (typeof value.newPassword !== "string" || value.newPassword.length < 12) return failure(400, "The new password needs at least 12 characters");
	return json({ success: true });
});

on("DELETE", "/api/v1/auth/account", async (context) => {
	const value = await body(context);
	if (typeof value?.password !== "string" || !value.password) return failure(400, "Enter your password");
	if (settings(context).twoFactor.enabled && !(await validCode(settings(context), value.code))) return failure(400, "The code is not valid");
	return json({ success: true });
});

on("GET", "/api/v1/auth/two-factor", (context) =>
	json({ enabled: settings(context).twoFactor.enabled, recoveryCodesLeft: settings(context).twoFactor.codes.length }),
);

on("POST", "/api/v1/auth/two-factor/setup", async (context) => {
	if (typeof (await body(context))?.password !== "string") return failure(400, "Enter your password");
	const secret = pick(BASE32, 32);
	settings(context).twoFactor.secret = secret;
	return json({
		secret,
		uri: `otpauth://totp/RabbitMail:${encodeURIComponent(context.account.email)}?secret=${secret}&issuer=RabbitMail&algorithm=SHA1&digits=6&period=30`,
	});
});

on("POST", "/api/v1/auth/two-factor/confirm", async (context) => {
	const current = settings(context);
	if (!(await validCode(current, (await body(context))?.code))) return failure(400, "The code is not valid. Check the time on your phone and try again");
	current.twoFactor.enabled = true;
	current.twoFactor.codes = recoveryCodes();
	return json({ recoveryCodes: current.twoFactor.codes });
});

on("POST", "/api/v1/auth/two-factor/recovery-codes", async (context) => {
	const current = settings(context);
	if (!(await validCode(current, (await body(context))?.code))) return failure(400, "The code is not valid");
	current.twoFactor.codes = recoveryCodes();
	return json({ recoveryCodes: current.twoFactor.codes });
});

on("POST", "/api/v1/auth/two-factor/disable", async (context) => {
	const current = settings(context);
	if (current.twoFactor.secret && !(await validCode(current, (await body(context))?.code))) return failure(400, "The code is not valid");
	current.twoFactor = { enabled: false, secret: null, codes: [] };
	return json({ enabled: false, recoveryCodesLeft: 0 });
});

on("GET", "/api/v1/auth/passkeys", (context) => json({ passkeys: settings(context).passkeys }));
on("POST", "/api/v1/auth/passkeys/options", () => failure(400, "Passkeys belong to a real RabbitMail Server, so the demo does not add one to your device"));

on("DELETE", "/api/v1/auth/passkeys/:id", (context) => {
	settings(context).passkeys = settings(context).passkeys.filter((item) => item.id !== context.params.id);
	return json({ passkeys: settings(context).passkeys });
});

on("GET", "/api/v1/auth/key-replacement", (context) => json({ keyId: context.state.vault.registration.keyId, previousKeys: [] }));
on("POST", "/api/v1/auth/key-replacement/challenge", () => failure(400, "The demo keeps its sample encryption key"));

on("GET", "/api/v1/app-passwords", (context) => json({ appPasswords: settings(context).appPasswords }));

on("POST", "/api/v1/app-passwords", async (context) => {
	const label = (await body(context))?.label;
	if (typeof label !== "string" || !label.trim() || label.length > 100) return failure(400, "Give the app password a name");
	const created = { id: crypto.randomUUID(), label: label.trim(), createdAt: iso(0), lastUsedAt: null };
	settings(context).appPasswords.push(created);
	return json({ appPassword: { ...created, secret: pick("abcdefghijkmnpqrstuvwxyz", 16).replace(/(.{4})(?!$)/gu, "$1-") } });
});

on("DELETE", "/api/v1/app-passwords/:id", (context) => {
	settings(context).appPasswords = settings(context).appPasswords.filter((item) => item.id !== context.params.id);
	return json({ success: true });
});

on("GET", "/api/v1/api-keys", (context) => json({ apiKeys: settings(context).apiKeys }));

on("POST", "/api/v1/api-keys", async (context) => {
	const request = await body(context);
	const label = request?.label;
	const requested: unknown[] = Array.isArray(request?.scopes) ? request.scopes : ["send"];
	const scopes = API_KEY_SCOPE_ORDER.filter((scope) => requested.includes(scope));
	const days = request?.expiresInDays === undefined ? 90 : request.expiresInDays;
	const addresses: unknown[] = Array.isArray(request?.allowedAddresses) ? request.allowedAddresses : [];
	if (typeof label !== "string" || !label.trim() || label.length > 100) return failure(400, "Give the API key a name");
	if (scopes.length === 0 || scopes.length !== requested.length) return failure(400, "Choose what the API key can do");
	if (days !== null && ![7, 30, 90, 365].includes(days as number)) return failure(400, "Choose an expiry of 7, 30, 90, 365 days or never");
	if (addresses.length > 20 || addresses.some((address) => typeof address !== "string" || !/^[0-9a-f.:]+(?:\/\d{1,3})?$/iu.test(address)))
		return failure(400, "List IP addresses or networks such as 203.0.113.7");
	const created = {
		id: crypto.randomUUID(),
		label: label.trim(),
		scopes,
		allowedAddresses: addresses as string[],
		createdAt: iso(0),
		expiresAt: days === null ? null : new Date(Date.now() + (days as number) * 86_400_000).toISOString(),
		expired: false,
		lastUsedAt: null,
		lastUsedAddress: null,
	};
	settings(context).apiKeys.push(created);
	return json({ apiKey: { ...created, secret: secretToken("rm") } });
});

on("DELETE", "/api/v1/api-keys/:id", (context) => {
	settings(context).apiKeys = settings(context).apiKeys.filter((item) => item.id !== context.params.id);
	return json({ success: true });
});

on("GET", "/api/v1/webhooks", (context) => json({ webhooks: settings(context).webhooks }));

on("POST", "/api/v1/webhooks", async (context) => {
	const request = await body(context);
	const url = request?.url;
	const requested: unknown[] = Array.isArray(request?.events) ? request.events : ["delivery"];
	const events = (["delivery", "received"] as const).filter((event) => requested.includes(event));
	if (typeof url !== "string" || !/^https:\/\/[^\s/]+/u.test(url) || url.length > 2000) return failure(400, "Give an https address");
	if (events.length === 0 || events.length !== requested.length) return failure(400, "Events must be delivery, received or both");
	const created = { id: crypto.randomUUID(), url, events, createdAt: iso(0), lastAttemptAt: null, lastResult: null };
	settings(context).webhooks.push(created);
	return json({ webhook: { ...created, secret: secretToken("whsec") } });
});

on("POST", "/api/v1/webhooks/:id/test", (context) => {
	const hook = settings(context).webhooks.find((item) => item.id === context.params.id);
	if (!hook) return failure(404, "The webhook was not found");
	hook.lastAttemptAt = iso(0);
	hook.lastResult = "not sent from the demo";
	return json({ ok: false, result: "The demo does not send requests to other servers" });
});

on("DELETE", "/api/v1/webhooks/:id", (context) => {
	settings(context).webhooks = settings(context).webhooks.filter((item) => item.id !== context.params.id);
	return json({ success: true });
});

on("GET", "/api/v1/aliases", (context) => aliasState(context));

on("POST", "/api/v1/aliases", async (context) => {
	const value = await body(context);
	const current = settings(context);
	const domain = context.account.email.split("@")[1] ?? "example.com";
	const prefix =
		typeof value?.prefix === "string"
			? value.prefix
					.toLowerCase()
					.replace(/[^a-z0-9]/gu, "")
					.slice(0, 20)
			: "";
	if (current.aliases.length >= ALIAS_LIMIT) return failure(400, `You can have at most ${ALIAS_LIMIT} aliases`);
	const created = alias(`${prefix ? `${prefix}.${pick(LOCAL_ALPHABET, 6)}` : pick(LOCAL_ALPHABET, 10)}@${domain}`, iso(0), 0, 0);
	current.aliases.unshift(created);
	return aliasState(context, created);
});

on("PATCH", "/api/v1/aliases/:address", async (context) => {
	const value = await body(context);
	const found = settings(context).aliases.find((item) => item.address === context.params.address);
	if (!found) return failure(404, "Alias not found");
	if (typeof value?.enabled === "boolean") found.enabled = value.enabled;
	if (value && "note" in value) found.note = (value.note as EncryptedVaultObject | null) ?? null;
	return aliasState(context);
});

on("DELETE", "/api/v1/aliases/:address", (context) => {
	const current = settings(context);
	if (!current.aliases.some((item) => item.address === context.params.address)) return failure(404, "Alias not found");
	current.aliases = current.aliases.filter((item) => item.address !== context.params.address);
	return aliasState(context);
});

on("GET", "/api/v1/mail-rules", (context) => rulesState(context));

on("POST", "/api/v1/mail-rules/forwarding", async (context) => {
	const target = (await body(context))?.target;
	if (typeof target !== "string" || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(target)) return failure(400, "Give a valid address to forward to");
	if (target.toLowerCase() === context.account.email) return failure(400, "Mail cannot be forwarded to the same mailbox");
	const code = pick("0123456789", 6);
	settings(context).forwarding = { target: target.toLowerCase(), verified: false, updatedAt: iso(0), code };
	await context.notice(target.toLowerCase(), "Confirm mail forwarding", [
		`Someone asked to forward the mail of ${context.account.email} to this address.`,
		`If that was you, enter this code in RabbitMail: ${code}`,
		"In the demo this message arrives here, because nobody outside this page gets mail.",
	]);
	return rulesState(context);
});

on("POST", "/api/v1/mail-rules/forwarding/confirm", async (context) => {
	const code = (await body(context))?.code;
	const forwarding = settings(context).forwarding;
	if (!forwarding) return failure(400, "Ask for a code first");
	if (typeof code !== "string" || code.trim() !== forwarding.code) return failure(400, "The code is not valid");
	forwarding.verified = true;
	forwarding.updatedAt = iso(0);
	return rulesState(context);
});

on("DELETE", "/api/v1/mail-rules/forwarding", (context) => {
	settings(context).forwarding = null;
	return rulesState(context);
});

on("PUT", "/api/v1/mail-rules/auto-reply", async (context) => {
	const value = await body(context);
	if (!value || typeof value.enabled !== "boolean" || typeof value.subject !== "string" || typeof value.body !== "string")
		return failure(400, "Request body is invalid");
	if (value.enabled && !value.body.trim()) return failure(400, "Write the reply people get");
	settings(context).autoReply = {
		enabled: value.enabled,
		subject: value.subject.slice(0, 200),
		body: value.body.slice(0, 10_000),
		startsOn: typeof value.startsOn === "string" && value.startsOn ? value.startsOn : null,
		endsOn: typeof value.endsOn === "string" && value.endsOn ? value.endsOn : null,
	};
	return rulesState(context);
});

on("GET", "/api/v1/import", async (context) => {
	const view = importView(context);
	const imported = settings(context).imported;

	if (imported && !imported.delivered && view.import?.lastStatus === "done") {
		imported.delivered = true;
		await context.importSample(imported.job.host);
	}

	return json(view);
});

on("POST", "/api/v1/import", async (context) => {
	const value = await body(context);
	const server = value?.server as { host?: unknown; port?: unknown; security?: unknown; username?: unknown } | undefined;
	if (!server || typeof server.host !== "string" || !server.host.trim() || typeof server.username !== "string" || !server.username.trim()) {
		return failure(400, "Give the server, your user name and your password");
	}
	if (typeof value?.password !== "string" || !value.password) return failure(400, "Give the server, your user name and your password");
	settings(context).imported = {
		job: {
			host: server.host.trim().toLowerCase(),
			port: typeof server.port === "number" ? server.port : 993,
			security: server.security === "starttls" ? "starttls" : "tls",
			username: server.username.trim(),
			keepSyncing: value.keepSyncing === true,
			includeJunk: value.includeJunk === true,
			createdAt: iso(0),
			lastStartedAt: iso(0),
			lastFinishedAt: null,
			lastStatus: "running",
			lastError: null,
		},
		startedAt: Date.now(),
		stopped: false,
		delivered: false,
	};
	return json(importView(context));
});

on("POST", "/api/v1/import/run", (context) => {
	const imported = settings(context).imported;
	if (!imported) return failure(404, "There is no import");
	if (importView(context).import?.lastStatus !== "running") {
		imported.startedAt = imported.delivered ? Date.now() - IMPORT_SECONDS * 1000 : Date.now();
		imported.stopped = false;
		imported.job.lastStartedAt = iso(0);
	}
	return json(importView(context));
});

on("POST", "/api/v1/import/stop", (context) => {
	const imported = settings(context).imported;
	if (imported && importView(context).import?.lastStatus === "running") imported.stopped = true;
	return json(importView(context));
});

on("PUT", "/api/v1/import", async (context) => {
	const value = await body(context);
	const imported = settings(context).imported;
	if (!imported) return failure(404, "There is no import");
	if (typeof value?.keepSyncing === "boolean") imported.job.keepSyncing = value.keepSyncing;
	if (typeof value?.includeJunk === "boolean") imported.job.includeJunk = value.includeJunk;
	return json(importView(context));
});

on("DELETE", "/api/v1/import", (context) => {
	settings(context).imported = null;
	return json(importView(context));
});

on("GET", "/api/v1/openpgp/published", (context) => json({ published: settings(context).published.map(({ key: _, ...item }) => item) }));

on("PUT", "/api/v1/openpgp/published", async (context) => {
	const publicKey = (await body(context))?.publicKey;
	if (typeof publicKey !== "string" || publicKey.length > 200_000) return failure(400, "Send one public key as publicKey");
	let key;

	try {
		key = await readKey(publicKey);
	} catch {
		return failure(400, "The public key could not be read");
	}

	const summary = summarize(key);
	if (hasSecret(key)) return failure(400, "Publish only the public key, never the private key");
	if (summary.revoked || summary.expired || !summary.canEncrypt) return failure(400, "This key is revoked, expired or cannot encrypt");
	const owned = new Set([context.account.email, ...settings(context).aliases.map((item) => item.address)]);
	const emails = summary.emails.filter((email) => owned.has(email));
	if (emails.length === 0) return failure(400, "The key must name one of your own addresses");
	settings(context).published = [
		...settings(context).published.filter((item) => !emails.includes(item.email)),
		...emails.map((email) => ({ email, fingerprint: summary.fingerprint, updatedAt: iso(0), autocrypt: true, key: publicKey })),
	];
	return json({ published: settings(context).published.map(({ key: _, ...item }) => item) });
});

on("DELETE", "/api/v1/openpgp/published/:fingerprint", (context) => {
	settings(context).published = settings(context).published.filter((item) => item.fingerprint !== context.params.fingerprint);
	return json({ published: settings(context).published.map(({ key: _, ...item }) => item) });
});

on("GET", "/api/v1/openpgp/lookup", (context) => {
	const email = (context.url.searchParams.get("email") ?? "").toLowerCase();

	for (const account of context.state.accounts) {
		const found = account.settings.published.find((item) => item.email === email);
		if (found) return json({ key: found.key, source: "local" });
	}

	return json({ key: null, source: null });
});

on("GET", "/api/v1/domains", (context) => json({ domains: settings(context).domains.map((item) => item.domain) }));
on("GET", "/api/v1/licenses/entitlements", (context) => json({ entitlements: settings(context).entitlements }));
on("POST", "/api/v1/licenses/redeem", () => failure(400, "License codes are checked by a real RabbitMail Server, so the demo cannot redeem one"));
on("POST", "/api/v1/domain-manager-invitations/redeem", () =>
	failure(400, "Invitations are checked by a real RabbitMail Server, so the demo cannot redeem one"),
);

on("GET", "/api/v1/domains/:domain/accounts", (context) => {
	const domain = domainOf(context);
	return domain ? json({ accounts: domain.mailboxes }) : failure(404, "The domain was not found");
});

on("GET", "/api/v1/domains/:domain/usage", (context) => {
	const domain = domainOf(context);
	if (!domain) return failure(404, "The domain was not found");
	return json({
		usage: {
			accountCount: domain.mailboxes.length,
			activeInvitations: domain.invitations.filter((item) => !item.usedAt && !item.revokedAt && item.expiresAt > iso(0)).length,
			storageUsedBytes: domain.mailboxes.reduce((sum, item) => sum + item.storageUsedBytes, 0),
			sentThisMonth: domain.mailboxes.reduce((sum, item) => sum + item.sentThisMonth, 0),
		},
	});
});

on("GET", "/api/v1/domains/:domain/dns", (context) => {
	const domain = domainOf(context);
	return domain ? json({ dns: dnsGuide(domain) }) : failure(404, "The domain was not found");
});

on("POST", "/api/v1/domains/:domain/verify", (context) => {
	const domain = domainOf(context);
	return domain ? json({ domain: domain.domain, dns: dnsGuide(domain) }) : failure(404, "The domain was not found");
});

on("PUT", "/api/v1/domains/:domain/accounts/:mailbox/status", async (context) => {
	const enabled = (await body(context))?.enabled;
	const mailbox = domainOf(context)?.mailboxes.find((item) => item.id === context.params.mailbox);
	if (!mailbox || typeof enabled !== "boolean") return failure(404, "The mailbox was not found");
	if (mailbox.manager && !enabled) return failure(400, "You cannot turn off your own mailbox");
	mailbox.enabled = enabled;
	return json({ account: mailbox });
});

on("PUT", "/api/v1/domains/:domain/accounts/:mailbox/limits", async (context) => {
	const value = await body(context);
	const mailbox = domainOf(context)?.mailboxes.find((item) => item.id === context.params.mailbox);
	if (!mailbox) return failure(404, "The mailbox was not found");
	const limit = (item: unknown) => (item === null ? null : typeof item === "number" && Number.isSafeInteger(item) && item >= 0 ? item : undefined);
	const storage = limit(value?.storageLimitBytes);
	const sending = limit(value?.monthlySendLimit);
	if (storage === undefined || sending === undefined) return failure(400, "Request body is invalid");
	mailbox.storageLimitBytes = storage;
	mailbox.monthlySendLimit = sending;
	return json({ account: mailbox });
});

on("GET", "/api/v1/domains/:domain/shared-mailboxes", (context) => {
	const domain = domainOf(context);
	return domain ? json({ sharedMailboxes: domain.shared }) : failure(404, "The domain was not found");
});

on("POST", "/api/v1/domains/:domain/shared-mailboxes", async (context) => {
	const value = await body(context);
	const domain = domainOf(context);
	if (!domain) return failure(404, "The domain was not found");
	const email = typeof value?.email === "string" ? value.email.trim().toLowerCase() : "";
	if (!email.endsWith(`@${domain.domain.name}`) || !/^[a-z0-9._-]+@/u.test(email)) return failure(400, `Use an address at ${domain.domain.name}`);
	if (domain.shared.some((item) => item.email === email) || domain.mailboxes.some((item) => item.email === email))
		return failure(409, "This address is already taken");
	const created: DomainSharedMailbox = {
		id: crypto.randomUUID(),
		email,
		displayName: typeof value?.displayName === "string" ? value.displayName.trim().slice(0, 100) : "",
		showMemberName: true,
		members: [],
	};
	domain.shared.push(created);
	return json({ sharedMailbox: created });
});

on("POST", "/api/v1/domains/:domain/shared-mailboxes/:shared/members", async (context) => {
	const value = await body(context);
	const shared = sharedMailbox(context);
	const domain = domainOf(context);
	if (!shared || !domain) return failure(404, "The shared mailbox was not found");
	const email = typeof value?.email === "string" ? value.email.trim().toLowerCase() : "";
	const role = value?.role === "read" || value?.role === "reply" || value?.role === "manage" ? value.role : null;
	const mailbox = domain.mailboxes.find((item) => item.email === email);
	if (!mailbox || !role) return failure(400, `Add a mailbox at ${domain.domain.name}`);
	const existing = shared.members.find((item) => item.email === email);
	if (existing) existing.role = role;
	else shared.members.push({ id: crypto.randomUUID(), email, displayName: email === context.account.email ? context.account.displayName : "", role });
	return json({ sharedMailbox: shared });
});

on("DELETE", "/api/v1/domains/:domain/shared-mailboxes/:shared/members/:member", (context) => {
	const shared = sharedMailbox(context);
	if (!shared) return failure(404, "The shared mailbox was not found");
	shared.members = shared.members.filter((item) => item.id !== context.params.member);
	return json({ sharedMailbox: shared });
});

on("PUT", "/api/v1/domains/:domain/shared-mailboxes/:shared", async (context) => {
	const value = await body(context);
	const shared = sharedMailbox(context);
	if (!shared || typeof value?.showMemberName !== "boolean") return failure(404, "The shared mailbox was not found");
	shared.showMemberName = value.showMemberName;
	return json({ sharedMailbox: shared });
});

on("GET", "/api/v1/domains/:domain/invitations", (context) => {
	const domain = domainOf(context);
	return domain ? json({ invitations: domain.invitations }) : failure(404, "The domain was not found");
});

on("POST", "/api/v1/domains/:domain/invitations", async (context) => {
	const value = await body(context);
	const domain = domainOf(context);
	if (!domain) return failure(404, "The domain was not found");
	const email = typeof value?.email === "string" ? value.email.trim().toLowerCase() : "";
	const days = Number(value?.validDays);
	if (!email.endsWith(`@${domain.domain.name}`)) return failure(400, `Invite an address at ${domain.domain.name}`);
	if (!Number.isInteger(days) || days < 1 || days > 30) return failure(400, "An invitation can stay valid for 1 to 30 days");
	const invitation: DomainMailboxInvitation = {
		id: crypto.randomUUID(),
		domainId: domain.domain.id,
		email,
		expiresAt: iso(days * DAY),
		usedBy: null,
		usedAt: null,
		revokedAt: null,
		createdBy: context.account.email,
		createdAt: iso(0),
		storageLimitBytes: typeof value?.storageLimitBytes === "number" ? value.storageLimitBytes : null,
		monthlySendLimit: typeof value?.monthlySendLimit === "number" ? value.monthlySendLimit : null,
	};
	domain.invitations.unshift(invitation);
	return json({ invitation: { ...invitation, secret: pick(LOCAL_ALPHABET, 32) } });
});

on("DELETE", "/api/v1/domains/:domain/invitations/:invitation", (context) => {
	const invitation = domainOf(context)?.invitations.find((item) => item.id === context.params.invitation);
	if (!invitation) return failure(404, "The invitation was not found");
	invitation.revokedAt = iso(0);
	return json({ success: true });
});

on("POST", "/api/v1/mail-accounts", () => failure(400, noServer));
on("POST", "/api/v1/mail-accounts/test", () => failure(400, noServer));
on("GET", "/api/v1/push", () => failure(404, "Notifications come from a real RabbitMail Server, so the demo cannot send them"));
on("PUT", "/api/v1/push/subscription", () => failure(404, "Notifications come from a real RabbitMail Server, so the demo cannot send them"));
