import {
	decrypt,
	encrypt,
	encryptionKeys,
	exportPrivateKey,
	exportPublicKey,
	generateKey,
	hasSecret,
	isLocked,
	lockKey,
	readKey,
	readKeys,
	signingKeys,
	summarize,
	supportsSeipdV2,
	unlockKey,
	verifyCleartext,
	verifyDetached,
	type KeyProfile,
	type KeySummary,
	type KeyUse,
	type PgpKey,
	type SignatureResult,
} from "@rabbitmail/openpgp";
import type { VaultObjectDescriptor, VaultRegistration } from "@rabbitmail/protocol";
import { decryptVaultObject, encryptVaultObject, type UnlockedVault } from "@rabbitmail/vault";
import { ApiError, getVaultObject, lookupPublicKey, putVaultObject } from "./api.ts";

export type ContactSource = "imported" | "server" | "wkd";

export interface OwnKey {
	key: PgpKey;
	summary: KeySummary;
	addedAt: string;
}

export interface ContactKey {
	email: string;
	key: PgpKey;
	summary: KeySummary;
	source: ContactSource;
	addedAt: string;
}

export interface SignatureState {
	status: "verified" | "mismatch" | "invalid" | "unknown" | "none";
	signer: string;
	evidence?: Array<Omit<SignatureResult, "signer"> & { signerEmail?: string; matchesSender: boolean | null }>;
}

export interface PgpState {
	kind: "decrypted" | "signed" | "locked";
	signature: SignatureState;
	decryptionKey?: KeyUse;
	reason?: string;
}

export interface ProtectedContent {
	state: PgpState;
	mime?: Uint8Array;
	text?: string;
}

interface StoredOwnKey {
	armored: string;
	addedAt: string;
}

interface StoredContactKey {
	email: string;
	armored: string;
	source: ContactSource;
	addedAt: string;
}

const PRIVATE_KEYS: VaultObjectDescriptor = { accountId: "openpgp", objectId: "private-keys", purpose: "private-key" };
const CONTACT_KEYS: VaultObjectDescriptor = { accountId: "openpgp", objectId: "contact-keys", purpose: "public-key" };
const MAX_KEY_TEXT = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const keyring = {
	own: [] as OwnKey[],
	contacts: [] as ContactKey[],
	loaded: false,
	error: "",
};

let loading: Promise<void> | undefined;
let context: { serverUrl: string; vault: UnlockedVault; registration: VaultRegistration } | undefined;

async function recordId(descriptor: VaultObjectDescriptor): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([descriptor.accountId, descriptor.objectId, descriptor.purpose]))),
	);
	let binary = "";
	for (const byte of digest) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

async function readStored<T>(descriptor: VaultObjectDescriptor): Promise<T[]> {
	if (!context) return [];
	let stored;

	try {
		stored = await getVaultObject(context.serverUrl, await recordId(descriptor));
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return [];
		throw error;
	}

	const plaintext = await decryptVaultObject(context.vault, stored.object);

	try {
		const parsed = JSON.parse(decoder.decode(plaintext)) as { version?: number; keys?: T[] };
		return Array.isArray(parsed.keys) ? parsed.keys : [];
	} finally {
		plaintext.fill(0);
	}
}

async function writeStored(descriptor: VaultObjectDescriptor, keys: unknown[]): Promise<void> {
	if (!context) throw new Error("Unlock your mailbox first");
	const plaintext = encoder.encode(JSON.stringify({ version: 1, keys }));

	try {
		await putVaultObject(context.serverUrl, await encryptVaultObject(context.registration, descriptor, plaintext));
	} finally {
		plaintext.fill(0);
	}
}

async function saveOwn(): Promise<void> {
	const stored: StoredOwnKey[] = [];
	for (const item of keyring.own) stored.push({ armored: await exportPrivateKey(item.key), addedAt: item.addedAt });
	await writeStored(PRIVATE_KEYS, stored);
}

async function saveContacts(): Promise<void> {
	await writeStored(
		CONTACT_KEYS,
		keyring.contacts.map((item): StoredContactKey => ({ email: item.email, armored: exportPublicKey(item.key), source: item.source, addedAt: item.addedAt })),
	);
}

async function load(): Promise<void> {
	const [own, contacts] = await Promise.all([readStored<StoredOwnKey>(PRIVATE_KEYS), readStored<StoredContactKey>(CONTACT_KEYS)]);
	const ownKeys: OwnKey[] = [];
	const contactKeys: ContactKey[] = [];

	for (const item of own) {
		const key = await readKey(item.armored).catch(() => null);
		if (key && hasSecret(key) && !isLocked(key)) ownKeys.push({ key, summary: summarize(key), addedAt: item.addedAt });
	}

	for (const item of contacts) {
		const key = await readKey(item.armored).catch(() => null);
		if (key) contactKeys.push({ email: item.email, key, summary: summarize(key), source: item.source, addedAt: item.addedAt });
	}

	keyring.own = ownKeys;
	keyring.contacts = contactKeys;
	keyring.loaded = true;
	keyring.error = "";
}

export function startKeyring(serverUrl: string, vault: UnlockedVault, registration: VaultRegistration): Promise<void> {
	if (context?.vault !== vault || context.serverUrl !== serverUrl) {
		resetKeyring();
		context = { serverUrl, vault, registration };
	} else {
		context.registration = registration;
	}

	loading ??= load().catch((error: unknown) => {
		loading = undefined;
		keyring.error = error instanceof Error ? error.message : "Your OpenPGP keys could not be loaded";
		throw error;
	});
	return loading;
}

export function resetKeyring(): void {
	for (const item of keyring.own) lockKey(item.key);
	keyring.own = [];
	keyring.contacts = [];
	keyring.loaded = false;
	keyring.error = "";
	loading = undefined;
	context = undefined;
}

export async function createOwnKey(name: string, email: string, profile: KeyProfile): Promise<OwnKey> {
	const generated = await generateKey({ name, email, profile });
	const item = { key: generated.key, summary: summarize(generated.key), addedAt: new Date().toISOString() };
	keyring.own = [...keyring.own, item];

	try {
		await saveOwn();
	} catch (error) {
		keyring.own = keyring.own.filter((entry) => entry !== item);
		throw error;
	}

	return item;
}

export async function importOwnKeys(text: string, passphrase: string): Promise<OwnKey[]> {
	if (text.length > MAX_KEY_TEXT) throw new Error("The key file is too large");
	const keys = await readKeys(text);

	if (keys.length === 0) throw new Error("No OpenPGP key was found");
	if (keys.some((key) => !hasSecret(key))) throw new Error("This is a public key. Add it under contact keys instead");

	for (const key of keys) {
		if (isLocked(key)) {
			try {
				await unlockKey(key, passphrase);
			} catch (error) {
				for (const unlocked of keys) lockKey(unlocked);
				throw error instanceof Error && /passphrase|decrypt|integrity/iu.test(error.message) ? new Error("The passphrase is not correct") : error;
			}
		}
	}

	const now = new Date().toISOString();
	const added = keys.map((key) => ({ key, summary: summarize(key), addedAt: now }));
	const previous = keyring.own;
	const fingerprints = new Set(added.map((item) => item.summary.fingerprint));
	keyring.own = [...previous.filter((item) => !fingerprints.has(item.summary.fingerprint)), ...added];

	try {
		await saveOwn();
	} catch (error) {
		keyring.own = previous;
		throw error;
	}

	for (const item of previous) {
		if (fingerprints.has(item.summary.fingerprint)) lockKey(item.key);
	}

	return added;
}

export async function removeOwnKey(fingerprint: string): Promise<void> {
	const previous = keyring.own;
	const removed = previous.filter((item) => item.summary.fingerprint === fingerprint);
	keyring.own = previous.filter((item) => item.summary.fingerprint !== fingerprint);

	try {
		await saveOwn();
	} catch (error) {
		keyring.own = previous;
		throw error;
	}

	for (const item of removed) lockKey(item.key);
}

export function ownKey(fingerprint: string): OwnKey | undefined {
	return keyring.own.find((item) => item.summary.fingerprint === fingerprint);
}

export function publicKeyText(fingerprint: string): string {
	const item = ownKey(fingerprint);
	if (!item) throw new Error("The key was not found");
	return exportPublicKey(item.key);
}

export async function protectedPrivateKey(fingerprint: string, passphrase: string): Promise<string> {
	const item = ownKey(fingerprint);
	if (!item) throw new Error("The key was not found");
	if (passphrase.length < 8) throw new Error("Use a passphrase of at least 8 characters to protect the exported key");
	return exportPrivateKey(item.key, passphrase);
}

async function publicOnly(key: PgpKey): Promise<PgpKey> {
	return hasSecret(key) ? readKey(exportPublicKey(key)) : key;
}

function addContact(key: PgpKey, emails: string[], source: ContactSource): ContactKey[] {
	const summary = summarize(key);
	const now = new Date().toISOString();
	const added = emails.map((email) => ({ email, key, summary, source, addedAt: now }));
	keyring.contacts = [...keyring.contacts.filter((item) => !(emails.includes(item.email) && item.summary.fingerprint === summary.fingerprint)), ...added];
	return added;
}

export async function importContactKeys(text: string): Promise<ContactKey[]> {
	if (text.length > MAX_KEY_TEXT) throw new Error("The key file is too large");
	const keys = await readKeys(text);
	if (keys.length === 0) throw new Error("No OpenPGP key was found");
	const previous = keyring.contacts;
	const added: ContactKey[] = [];

	for (const key of keys) {
		const shared = await publicOnly(key);
		const emails = summarize(shared).emails;
		if (emails.length === 0) throw new Error("The key does not name an email address");
		added.push(...addContact(shared, emails, "imported"));
	}

	try {
		await saveContacts();
	} catch (error) {
		keyring.contacts = previous;
		throw error;
	}

	return added;
}

export async function removeContactKey(email: string, fingerprint: string): Promise<void> {
	const previous = keyring.contacts;
	keyring.contacts = previous.filter((item) => !(item.email === email && item.summary.fingerprint === fingerprint));

	try {
		await saveContacts();
	} catch (error) {
		keyring.contacts = previous;
		throw error;
	}
}

export function contactKeyText(email: string, fingerprint: string): string {
	const item = keyring.contacts.find((entry) => entry.email === email && entry.summary.fingerprint === fingerprint);
	if (!item) throw new Error("The key was not found");
	return exportPublicKey(item.key);
}

function usable(summary: KeySummary): boolean {
	return !summary.revoked && !summary.expired && summary.canEncrypt;
}

function newest<T extends { summary: KeySummary }>(items: T[]): T | undefined {
	return [...items].sort((left, right) => right.summary.created.localeCompare(left.summary.created))[0];
}

export function keyFor(email: string): PgpKey | undefined {
	const address = email.toLowerCase();
	return (
		newest(keyring.own.filter((item) => usable(item.summary) && item.summary.emails.includes(address)))?.key ??
		newest(keyring.contacts.filter((item) => item.email === address && usable(item.summary)))?.key
	);
}

const lookedUp = new Map<string, number>();

export async function findRecipientKeys(emails: string[]): Promise<Map<string, PgpKey | null>> {
	const found = new Map<string, PgpKey | null>();
	let changed = false;

	await Promise.all(
		[...new Set(emails.map((email) => email.toLowerCase()))].map(async (email) => {
			const known = keyFor(email);

			if (known || !context) {
				found.set(email, known ?? null);
				return;
			}

			if (Date.now() - (lookedUp.get(email) ?? 0) < 60_000) {
				found.set(email, null);
				return;
			}

			lookedUp.set(email, Date.now());

			try {
				const result = await lookupPublicKey(context.serverUrl, email);
				const key = result.key ? await readKey(result.key) : null;

				if (key && result.source && summarize(key).emails.includes(email) && usable(summarize(key))) {
					addContact(await publicOnly(key), [email], result.source === "local" ? "server" : "wkd");
					changed = true;
					found.set(email, key);
					return;
				}
			} catch {
				found.set(email, null);
				return;
			}

			found.set(email, null);
		}),
	);

	if (changed) await saveContacts().catch(() => undefined);
	return found;
}

function signingKeyFor(address: string, needsV4: boolean): PgpKey | undefined {
	const candidates = keyring.own.filter(
		(item) => !item.summary.revoked && !item.summary.expired && signingKeys(item.key).length > 0 && (!needsV4 || item.summary.version === 4),
	);
	return (newest(candidates.filter((item) => item.summary.emails.includes(address))) ?? newest(candidates))?.key;
}

function selfKeyFor(address: string, needsV4: boolean): PgpKey | undefined {
	const candidates = keyring.own.filter((item) => usable(item.summary) && encryptionKeys(item.key).length > 0 && (!needsV4 || item.summary.version === 4));
	return (newest(candidates.filter((item) => item.summary.emails.includes(address))) ?? newest(candidates))?.key;
}

export interface EncryptedDraft {
	from: { name: string; address: string };
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	text: string;
	html: string;
	attachments: Array<{ name: string; type: string; content: Uint8Array }>;
	inReplyTo?: string;
	references?: string[];
}

export async function encryptDraft(draft: EncryptedDraft): Promise<string> {
	const visible = [...new Set([...draft.to, ...draft.cc].map((email) => email.toLowerCase()))];
	const hidden = [...new Set(draft.bcc.map((email) => email.toLowerCase()))].filter((email) => !visible.includes(email));
	const keys = await findRecipientKeys([...visible, ...hidden]);
	const missing = [...keys].filter(([, key]) => !key).map(([email]) => email);

	if (missing.length > 0) {
		throw new Error(`No OpenPGP key was found for ${missing.join(", ")}. Add their key under Settings or turn off encryption`);
	}

	const recipientKeys = visible.map((email) => keys.get(email)!);
	const hiddenKeys = hidden.map((email) => keys.get(email)!);
	const needsV4 = [...recipientKeys, ...hiddenKeys].some((key) => !supportsSeipdV2(key));
	const address = draft.from.address.toLowerCase();
	const self = selfKeyFor(address, needsV4);
	const signer = signingKeyFor(address, needsV4);

	if (!self || !signer) {
		throw new Error(
			keyring.own.length === 0
				? "Create or import your own OpenPGP key under Settings before sending encrypted mail"
				: "A recipient uses an older OpenPGP app that cannot read post quantum messages. Create a Curve25519 key under Settings to write to them",
		);
	}

	const mime = buildMime(draft);

	try {
		return (await encrypt({
			data: mime,
			recipients: [...recipientKeys, self].filter((key, index, list) => list.indexOf(key) === index),
			hiddenRecipients: hiddenKeys.filter((key) => !recipientKeys.includes(key) && key !== self),
			signingKey: signer,
			armored: true,
		})) as string;
	} finally {
		mime.fill(0);
	}
}

function encodedWord(value: string): string {
	if (!/[^\x20-\x7e]/u.test(value)) return value;
	const words: string[] = [];
	let current = "";

	for (const character of value) {
		if (encoder.encode(current + character).length > 45) {
			words.push(current);
			current = "";
		}
		current += character;
	}

	if (current) words.push(current);
	return words.map((word) => `=?UTF-8?B?${base64(encoder.encode(word))}?=`).join("\r\n ");
}

function mailbox(name: string, address: string): string {
	if (!name) return `<${address}>`;
	const shown = /^[\x20-\x7e]*$/u.test(name) ? `"${name.replace(/["\\]/gu, "\\$&")}"` : encodedWord(name);
	return `${shown} <${address}>`;
}

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

function wrapped(bytes: Uint8Array): string {
	return (base64(bytes).match(/.{1,76}/gu) ?? []).join("\r\n");
}

function parameter(name: string, value: string): string {
	if (/^[\x20-\x7e]*$/u.test(value)) return `${name}="${value.replace(/["\\]/gu, "\\$&")}"`;
	return `${name}*=UTF-8''${encodeURIComponent(value).replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function boundary(): string {
	return `rabbitmail-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function rfc2822Date(date: Date): string {
	const offset = -date.getTimezoneOffset();
	const sign = offset >= 0 ? "+" : "-";
	const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
	const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
	const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()];
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()];
	const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map((value) => String(value).padStart(2, "0")).join(":");
	return `${day}, ${date.getDate()} ${month} ${date.getFullYear()} ${time} ${sign}${hours}${minutes}`;
}

function textPart(type: "plain" | "html", value: string): string {
	return `Content-Type: text/${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapped(encoder.encode(value.replace(/\r?\n/gu, "\r\n")))}\r\n`;
}

export function buildMime(draft: EncryptedDraft, date = new Date()): Uint8Array<ArrayBuffer> {
	const headers = [
		`From: ${mailbox(draft.from.name, draft.from.address)}`,
		`To: ${draft.to.join(",\r\n ")}`,
		...(draft.cc.length > 0 ? [`Cc: ${draft.cc.join(",\r\n ")}`] : []),
		`Subject: ${encodedWord(draft.subject)}`,
		`Date: ${rfc2822Date(date)}`,
		...(draft.inReplyTo ? [`In-Reply-To: ${draft.inReplyTo}`] : []),
		...(draft.references && draft.references.length > 0 ? [`References: ${draft.references.join("\r\n ")}`] : []),
	];
	const alternative = boundary();
	const body = draft.html
		? `Content-Type: multipart/alternative; boundary="${alternative}"\r\n\r\n--${alternative}\r\n${textPart("plain", draft.text)}--${alternative}\r\n${textPart("html", draft.html)}--${alternative}--\r\n`
		: textPart("plain", draft.text);

	if (draft.attachments.length === 0) {
		const [first, ...rest] = body.split("\r\n");
		return encoder.encode(`${first}; protected-headers="v1"\r\n${headers.join("\r\n")}\r\n${rest.join("\r\n")}`);
	}

	const mixed = boundary();
	const parts = draft.attachments.map(
		(attachment) =>
			`--${mixed}\r\nContent-Type: ${attachment.type || "application/octet-stream"}; ${parameter("name", attachment.name)}\r\nContent-Disposition: attachment; ${parameter("filename", attachment.name)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapped(attachment.content)}\r\n`,
	);
	return encoder.encode(
		`Content-Type: multipart/mixed; boundary="${mixed}"; protected-headers="v1"\r\n${headers.join("\r\n")}\r\n\r\n--${mixed}\r\n${body}${parts.join("")}--${mixed}--\r\n`,
	);
}

function verificationKeys(): PgpKey[] {
	return [...keyring.own.map((item) => item.key), ...keyring.contacts.map((item) => item.key)];
}

function signatureState(results: SignatureResult[], sender: string): SignatureState {
	if (results.length === 0) return { status: "none", signer: "" };
	const evidence = results.map(({ signer, ...details }) => {
		const emails = signer ? summarize(signer).emails : [];
		const signerEmail = sender && emails.includes(sender) ? sender : emails[0];
		return { ...details, ...(signerEmail && { signerEmail }), matchesSender: details.valid === true ? !sender || emails.includes(sender) : null };
	});
	const valid =
		results.find((result) => result.valid === true && (!sender || (result.signer && summarize(result.signer).emails.includes(sender)))) ??
		results.find((result) => result.valid === true);

	if (valid) {
		const emails = valid.signer ? summarize(valid.signer).emails : [];
		const signer = (sender && emails.includes(sender) ? sender : emails[0]) ?? valid.fingerprint ?? valid.keyId;
		return { status: !sender || emails.includes(sender) ? "verified" : "mismatch", signer, evidence };
	}

	const invalid = results.find((result) => result.valid === false);
	if (invalid) return { status: "invalid", signer: invalid.fingerprint ?? invalid.keyId, evidence };
	return { status: "unknown", signer: results[0]!.fingerprint ?? results[0]!.keyId, evidence };
}

async function learnSigner(sender: string): Promise<boolean> {
	if (!sender || !context || keyring.contacts.some((item) => item.email === sender)) return false;
	const before = keyring.contacts.length;
	await findRecipientKeys([sender]);
	return keyring.contacts.length > before;
}

function latin1(bytes: Uint8Array): string {
	let text = "";
	for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return text;
}

function fromLatin1(text: string): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(text.length);
	for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index) & 0xff;
	return bytes;
}

function headerBlock(text: string): { headers: string; body: number } {
	const match = /\r?\n\r?\n/u.exec(text);
	return match ? { headers: text.slice(0, match.index), body: match.index + match[0].length } : { headers: text, body: text.length };
}

function contentType(headers: string): string {
	const unfolded = headers.replace(/\r?\n[ \t]+/gu, " ");
	return /^content-type:\s*(.*)$/imu.exec(unfolded)?.[1] ?? "";
}

function typeParameter(type: string, name: string): string | undefined {
	const match = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "iu").exec(type);
	return match?.[1] ?? match?.[2];
}

function multipartParts(text: string, start: number, marker: string): Array<{ start: number; end: number }> {
	const delimiter = `--${marker}`;
	const parts: Array<{ start: number; end: number }> = [];
	let position = text.indexOf(delimiter, start);

	while (position >= 0) {
		const lineEnd = text.indexOf("\n", position);
		if (lineEnd < 0 || text.startsWith(`${delimiter}--`, position)) break;
		const next = text.indexOf(`\n${delimiter}`, lineEnd);
		if (next < 0) break;
		const end = text[next - 1] === "\r" ? next - 1 : next;
		parts.push({ start: lineEnd + 1, end });
		position = next + 1;
	}

	return parts;
}

function partBody(text: string, part: { start: number; end: number }): string {
	const slice = text.slice(part.start, part.end);
	const { headers, body } = headerBlock(slice);
	const value = slice.slice(body);
	return /content-transfer-encoding:\s*base64/iu.test(headers) ? atob(value.replace(/\s+/gu, "")) : value;
}

function canonical(text: string): Uint8Array<ArrayBuffer> {
	return fromLatin1(text.replace(/\r?\n/gu, "\r\n"));
}

async function verifySigned(raw: Uint8Array, sender: string): Promise<ProtectedContent | null> {
	const text = latin1(raw);
	const { headers, body } = headerBlock(text);
	const type = contentType(headers);

	if (!/^multipart\/signed/iu.test(type) || !/application\/pgp-signature/iu.test(typeParameter(type, "protocol") ?? "")) return null;
	const marker = typeParameter(type, "boundary");
	if (!marker) return null;
	const parts = multipartParts(text, body, marker);
	if (parts.length < 2) return null;
	const signed = canonical(text.slice(parts[0]!.start, parts[0]!.end));
	const signature = partBody(text, parts[1]!);
	let results = await verifyDetached(signed, signature, verificationKeys()).catch(() => []);

	if (results.length > 0 && results.every((result) => result.valid === null) && (await learnSigner(sender))) {
		results = await verifyDetached(signed, signature, verificationKeys()).catch(() => []);
	}

	return { state: { kind: "signed", signature: signatureState(results, sender) }, mime: signed };
}

function armoredBlock(text: string, kind: "MESSAGE" | "SIGNED MESSAGE"): string | undefined {
	const begin = text.indexOf(`-----BEGIN PGP ${kind}-----`);
	if (begin < 0) return undefined;
	const endMarker = kind === "MESSAGE" ? "-----END PGP MESSAGE-----" : "-----END PGP SIGNATURE-----";
	const end = text.indexOf(endMarker, begin);
	return end < 0 ? undefined : text.slice(begin, end + endMarker.length);
}

function looksLikeMime(data: Uint8Array): boolean {
	const head = latin1(data.subarray(0, Math.min(data.length, 4096)));
	return /^(?:[\w-]+:[^\n]*\r?\n(?:[ \t][^\n]*\r?\n)*)*content-type:/iu.test(head);
}

async function decryptPayload(payload: Uint8Array | string, sender: string): Promise<ProtectedContent> {
	if (keyring.own.length === 0) {
		return { state: { kind: "locked", signature: { status: "none", signer: "" }, reason: "Add your OpenPGP key under Settings to read this message" } };
	}

	try {
		let result = await decrypt(
			payload,
			keyring.own.map((item) => item.key),
			verificationKeys(),
		);

		if (result.signatures.length > 0 && result.signatures.every((item) => item.valid === null) && (await learnSigner(sender))) {
			result.data.fill(0);
			result = await decrypt(
				payload,
				keyring.own.map((item) => item.key),
				verificationKeys(),
			);
		}

		const state: PgpState = { kind: "decrypted", signature: signatureState(result.signatures, sender), decryptionKey: result.decryptionKey };

		if (looksLikeMime(result.data)) {
			const nested = await verifySigned(result.data, sender);

			if (nested?.mime) {
				if (state.signature.status === "none") state.signature = nested.state.signature;
				result.data.fill(0);
				return { state, mime: nested.mime };
			}

			return { state, mime: result.data };
		}

		const text = new TextDecoder().decode(result.data);
		result.data.fill(0);
		return { state, text };
	} catch (error) {
		return {
			state: {
				kind: "locked",
				signature: { status: "none", signer: "" },
				reason: error instanceof Error ? error.message : "The message could not be decrypted",
			},
		};
	}
}

export interface ProtectedSource {
	raw: Uint8Array;
	contentType: string;
	text: string;
	attachments: Array<{ mimeType: string; content: ArrayBuffer | Uint8Array | string }>;
	sender: string;
}

function attachmentBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
	return typeof content === "string" ? encoder.encode(content) : content instanceof Uint8Array ? content : new Uint8Array(content);
}

export async function openProtected(source: ProtectedSource): Promise<ProtectedContent | null> {
	const sender = source.sender.toLowerCase();

	if (/multipart\/encrypted/iu.test(source.contentType) || source.attachments.some((item) => item.mimeType === "application/pgp-encrypted")) {
		const candidates = source.attachments.filter((item) => item.mimeType !== "application/pgp-encrypted");
		const armored = candidates.map((item) => latin1(attachmentBytes(item.content))).find((text) => text.includes("-----BEGIN PGP MESSAGE-----"));
		const payload = armored ? armoredBlock(armored, "MESSAGE") : candidates[0] ? attachmentBytes(candidates[0].content) : undefined;

		if (!payload) {
			return { state: { kind: "locked", signature: { status: "none", signer: "" }, reason: "The encrypted part of this message is missing" } };
		}

		return decryptPayload(payload, sender);
	}

	const signed = await verifySigned(source.raw, sender);
	if (signed) return { state: signed.state };

	const inline = armoredBlock(source.text, "MESSAGE");
	if (inline) return decryptPayload(inline, sender);

	const cleartext = armoredBlock(source.text, "SIGNED MESSAGE");

	if (cleartext) {
		try {
			let result = await verifyCleartext(cleartext, verificationKeys());

			if (result.signatures.every((item) => item.valid === null) && (await learnSigner(sender))) {
				result = await verifyCleartext(cleartext, verificationKeys());
			}

			return { state: { kind: "signed", signature: signatureState(result.signatures, sender) }, text: result.text };
		} catch {
			return null;
		}
	}

	return null;
}

export function describeState(state: PgpState): { label: string; detail: string; tone: "good" | "warn" | "bad" | "plain" } {
	const signature = state.signature;
	const signed =
		signature.status === "verified"
			? `Signed by ${signature.signer}`
			: signature.status === "mismatch"
				? `Signed by ${signature.signer}, which is not the sender address`
				: signature.status === "invalid"
					? "The signature does not match the message"
					: signature.status === "unknown"
						? "Signed with a key you do not have"
						: "";

	if (state.kind === "locked") return { label: "OpenPGP encrypted", detail: state.reason ?? "The message could not be decrypted", tone: "warn" };

	const tone = signature.status === "verified" ? "good" : signature.status === "invalid" || signature.status === "mismatch" ? "bad" : "plain";

	if (state.kind === "decrypted") {
		return { label: "OpenPGP encrypted", detail: signed ? `Decrypted. ${signed}` : "Decrypted. The message is not signed", tone };
	}

	return { label: "OpenPGP signed", detail: signed, tone };
}
