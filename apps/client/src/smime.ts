import { t } from "./i18n.ts";
import {
	NotRecipientError,
	certificateFor,
	cmsKind,
	decryptEnveloped,
	encryptData,
	fromBase64,
	parseCertificate,
	readCertificates,
	readPkcs12,
	readPrivateKey,
	signData,
	supportsAuthenticated,
	toBase64,
	validateChain,
	verifySigned,
	writePkcs12,
	type Certificate,
	type SignedContent,
	type StoredIdentity,
} from "@rabbitmail/smime";
import { smimeEntity, type SmimeBody } from "./mime-compose.ts";
import {
	buildMime,
	canonical,
	contentType,
	fromLatin1,
	headerBlock,
	keyring,
	latin1,
	multipartParts,
	partBody,
	saveCertificateKeys,
	saveContactCertificates,
	typeParameter,
	type EncryptedDraft,
	type PgpState,
	type ProtectedContent,
	type SignatureState,
	type StoredCertificateKey,
	type StoredContactCertificate,
} from "./openpgp.ts";

export interface CertificateFacts {
	name: string;
	subject: string;
	emails: string[];
	issuer: string;
	serial: string;
	fingerprint: string;
	notBefore: string;
	notAfter: string;
	key: string;
}

export interface SmimeSigner {
	status: "verified" | "mismatch" | "invalid" | "untrusted" | "unknown";
	reason: string;
	algorithm: string;
	signedAt?: string;
	certificate?: CertificateFacts;
	chain: string[];
	trust: "authority" | "you" | "none";
	canTrust: boolean;
}

export interface SmimeDetails {
	signers: SmimeSigner[];
	cipher?: string;
	authenticated?: boolean;
	keyAlgorithm?: string;
	recipient?: CertificateFacts;
}

export interface OwnCertificateView extends CertificateFacts {
	status: string;
	usable: boolean;
	canSign: boolean;
	canEncrypt: boolean;
	issuerTrusted: boolean;
}

export interface ContactCertificateView extends CertificateFacts {
	email: string;
	status: string;
	usable: boolean;
	source: "imported" | "message";
	pinned: boolean;
	note: string;
}

export interface SmimeSource {
	raw: Uint8Array;
	sender: string;
	date?: Date;
}

interface OwnCertificate {
	identity: StoredIdentity;
	addedAt: string;
}

interface ContactCertificate {
	email: string;
	certificate: Certificate;
	chain: Certificate[];
	source: "imported" | "message";
	trusted: boolean;
	authenticated: boolean;
	addedAt: string;
}

const MAX_OWN = 20;
const MAX_CONTACTS = 1000;
const MAX_CHAIN = 3;
const MAX_DEPTH = 4;
const LOCKED = t("Unlock your keys first");
const encoder = new TextEncoder();
const NO_SIGNATURE: SignatureState = { status: "none", signer: "" };

export const smime = { own: [] as OwnCertificateView[], contacts: [] as ContactCertificateView[], ready: false };

let viewOwn: StoredCertificateKey[] | undefined;
let viewContacts: StoredContactCertificate[] | undefined;

function current(): boolean {
	return smime.ready && viewOwn === keyring.smime && viewContacts === keyring.certificates;
}

export function ownCertificateViews(): OwnCertificateView[] {
	return current() ? smime.own : [];
}

export function contactCertificateViews(): ContactCertificateView[] {
	return current() ? smime.contacts : [];
}

export function canSignAs(address: string): boolean {
	const email = address.toLowerCase();
	return ownCertificateViews().some((item) => item.usable && item.canSign && item.emails.includes(email));
}

export async function syncSmime(): Promise<boolean> {
	if (current()) return false;
	await refreshSmime();
	return true;
}

let ownSource: StoredCertificateKey[] | undefined;
let ownParsed: OwnCertificate[] = [];
let contactSource: StoredContactCertificate[] | undefined;
let contactParsed: ContactCertificate[] = [];
let anchors: Promise<Certificate[]> | undefined;
let testAnchors: Certificate[] | undefined;
const seen = new Map<string, { certificate: Certificate; chain: Certificate[]; authenticated: boolean }>();

export function useTrustAnchors(certificates: Certificate[] | undefined): void {
	testAnchors = certificates;
}

function roots(): Promise<Certificate[]> {
	if (testAnchors) return Promise.resolve(testAnchors);
	anchors ??= import("@rabbitmail/smime/roots").then(({ ROOTS }) => Promise.all(ROOTS.map((root) => parseCertificate(fromBase64(root)))));
	return anchors;
}

async function parsedList(values: string[]): Promise<Certificate[]> {
	const list: Certificate[] = [];

	for (const value of values) {
		const certificate = await parseCertificate(fromBase64(value)).catch(() => undefined);
		if (certificate) list.push(certificate);
	}

	return list;
}

async function ownCertificates(): Promise<OwnCertificate[]> {
	if (ownSource === keyring.smime) return ownParsed;
	const source = keyring.smime;
	const parsed: OwnCertificate[] = [];

	for (const item of source) {
		try {
			const [certificate, ...chain] = await parsedList(item.certificates);
			if (certificate) parsed.push({ identity: { key: readPrivateKey(fromBase64(item.key)), certificate, chain }, addedAt: item.addedAt });
		} catch {
			continue;
		}
	}

	ownSource = source;
	ownParsed = parsed;
	return parsed;
}

async function contactCertificates(): Promise<ContactCertificate[]> {
	if (contactSource === keyring.certificates) return contactParsed;
	const source = keyring.certificates;
	const parsed: ContactCertificate[] = [];

	for (const item of source) {
		const [certificate] = await parsedList([item.certificate]);
		if (certificate) parsed.push({ ...item, certificate, chain: await parsedList(item.chain) });
	}

	contactSource = source;
	contactParsed = parsed;
	return parsed;
}

function facts(certificate: Certificate): CertificateFacts {
	return {
		name: certificate.commonName || certificate.emails[0] || certificate.subjectName,
		subject: certificate.subjectName,
		emails: certificate.emails,
		issuer: certificate.issuerLabel,
		serial: Array.from(certificate.serial, (byte) => byte.toString(16).padStart(2, "0")).join(""),
		fingerprint: certificate.fingerprint,
		notBefore: certificate.notBefore.toISOString(),
		notAfter: certificate.notAfter.toISOString(),
		key: certificate.key.label,
	};
}

function validity(certificate: Certificate, at: Date): string {
	return at > certificate.notAfter ? t("Expired") : at < certificate.notBefore ? t("Not valid yet") : t("Valid");
}

function canEncryptTo(certificate: Certificate): boolean {
	return (certificate.key.type === "rsa" || certificate.key.type === "ec") && certificateFor(certificate, "encrypt");
}

function canSignWith(certificate: Certificate): boolean {
	return certificate.key.type !== "other" && certificateFor(certificate, "sign");
}

export async function refreshSmime(): Promise<void> {
	const now = new Date();
	const ownSeen = keyring.smime;
	const contactsSeen = keyring.certificates;
	const [own, contacts] = await Promise.all([ownCertificates(), contactCertificates()]);
	const trusted = own.length + contacts.length > 0 ? await roots() : [];
	const ownViews: OwnCertificateView[] = [];

	for (const { identity } of own) {
		const status = validity(identity.certificate, now);
		const chain = await validateChain(identity.certificate, identity.chain, trusted, now);
		ownViews.push({
			...facts(identity.certificate),
			status,
			usable: status === "Valid",
			canSign: canSignWith(identity.certificate),
			canEncrypt: canEncryptTo(identity.certificate),
			issuerTrusted: chain.trusted,
		});
	}

	const contactViews: ContactCertificateView[] = [];

	for (const contact of contacts) {
		const dates = validity(contact.certificate, now);
		const chain = dates === "Valid" && !contact.trusted ? await validateChain(contact.certificate, contact.chain, trusted, now) : undefined;
		const status =
			dates !== "Valid"
				? dates
				: !canEncryptTo(contact.certificate)
					? t("Cannot encrypt")
					: contact.trusted
						? t("Trusted by you")
						: chain?.trusted
							? t("Trusted")
							: t("Issuer not trusted");
		contactViews.push({
			...facts(contact.certificate),
			email: contact.email,
			status,
			usable: status === t("Trusted") || status === t("Trusted by you"),
			source: contact.source,
			pinned: contact.trusted,
			note: chain && !chain.trusted ? chain.reason : "",
		});
	}

	smime.own = ownViews;
	smime.contacts = contactViews;
	smime.ready = true;
	viewOwn = ownSeen;
	viewContacts = contactsSeen;
}

export function resetSmime(): void {
	smime.own = [];
	smime.contacts = [];
	smime.ready = false;
	viewOwn = undefined;
	viewContacts = undefined;
	ownSource = undefined;
	ownParsed = [];
	contactSource = undefined;
	contactParsed = [];
	seen.clear();
}

export async function importOwnCertificate(file: Uint8Array, password: string): Promise<string[]> {
	const identities = await readPkcs12(file, password);
	const added: StoredCertificateKey[] = [];
	const emails: string[] = [];
	const now = new Date().toISOString();

	for (const identity of identities) {
		if (identity.certificate.emails.length === 0) throw new Error(t("The certificate does not name an email address, so it cannot be used for mail"));
		emails.push(...identity.certificate.emails);
		added.push({
			key: toBase64(identity.key.pkcs8),
			certificates: [identity.certificate, ...identity.chain.slice(0, MAX_CHAIN)].map((item) => toBase64(item.raw)),
			addedAt: now,
		});
	}

	const replaced = new Set(added.map((item) => item.certificates[0]));
	const next = [...keyring.smime.filter((item) => !replaced.has(item.certificates[0])), ...added];
	if (next.length > MAX_OWN) throw new Error(t("You can keep up to {limit} certificates. Remove one you no longer use first", { limit: MAX_OWN }));
	await saveCertificateKeys(next);
	await refreshSmime();
	return [...new Set(emails)];
}

export async function removeOwnCertificate(fingerprint: string): Promise<void> {
	const own = await ownCertificates();
	const index = own.findIndex((item) => item.identity.certificate.fingerprint === fingerprint);
	if (index < 0) throw new Error(t("The certificate was not found"));
	const stored = keyring.smime.find((item) => item.certificates[0] === toBase64(own[index]!.identity.certificate.raw));
	await saveCertificateKeys(keyring.smime.filter((item) => item !== stored));
	await refreshSmime();
}

export async function exportOwnCertificate(fingerprint: string, password: string): Promise<Uint8Array<ArrayBuffer>> {
	if (keyring.protection === "locked") throw new Error(LOCKED);
	if (password.length < 8) throw new Error(t("Use a password of at least 8 characters to protect the file"));
	const found = (await ownCertificates()).find((item) => item.identity.certificate.fingerprint === fingerprint);
	if (!found) throw new Error(t("The certificate was not found"));
	return writePkcs12(found.identity, password);
}

function sameContact(left: StoredContactCertificate, email: string, certificate: string): boolean {
	return left.email === email && left.certificate === certificate;
}

export async function importContactCertificates(file: Uint8Array | string): Promise<string[]> {
	const certificates = await readCertificates(file);
	const leaves = certificates.filter((item) => !item.ca && item.emails.length > 0);
	if (leaves.length === 0) throw new Error(t("No certificate with an email address was found"));
	const chain = certificates
		.filter((item) => item.ca)
		.slice(0, MAX_CHAIN)
		.map((item) => toBase64(item.raw));
	const now = new Date().toISOString();
	let next = keyring.certificates;
	const emails: string[] = [];

	for (const leaf of leaves) {
		const encoded = toBase64(leaf.raw);

		for (const email of leaf.emails.slice(0, 5)) {
			emails.push(email);
			const existing = next.find((item) => sameContact(item, email, encoded));
			next = [
				...next.filter((item) => item !== existing),
				{
					email,
					certificate: encoded,
					chain,
					source: "imported",
					trusted: existing?.trusted ?? false,
					authenticated: existing?.authenticated ?? false,
					addedAt: now,
				},
			];
		}
	}

	if (next.length > MAX_CONTACTS) throw new Error(t("There are too many certificates. Remove some you no longer need first"));
	await saveContactCertificates(next);
	await refreshSmime();
	return [...new Set(emails)];
}

export async function removeContactCertificate(email: string, fingerprint: string): Promise<void> {
	const target = (await contactCertificates()).find((item) => item.email === email && item.certificate.fingerprint === fingerprint);
	if (!target) return;
	const encoded = toBase64(target.certificate.raw);
	await saveContactCertificates(keyring.certificates.filter((item) => !sameContact(item, email, encoded)));
	await refreshSmime();
}

export async function setCertificateTrusted(fingerprint: string, trusted: boolean): Promise<void> {
	const contacts = await contactCertificates();
	const known = contacts.find((item) => item.certificate.fingerprint === fingerprint);
	const fresh = seen.get(fingerprint);
	const certificate = known?.certificate ?? fresh?.certificate;
	if (!certificate) throw new Error(t("The certificate was not found. Open the message again"));
	const encoded = toBase64(certificate.raw);
	let next = keyring.certificates.map((item) => (item.certificate === encoded ? { ...item, trusted } : item));

	if (!known && fresh && trusted) {
		const now = new Date().toISOString();
		const chain = fresh.chain.slice(0, MAX_CHAIN).map((item) => toBase64(item.raw));
		next = [
			...next,
			...certificate.emails.slice(0, 5).map((email): StoredContactCertificate => ({
				email,
				certificate: encoded,
				chain,
				source: "message",
				trusted: true,
				authenticated: fresh.authenticated,
				addedAt: now,
			})),
		];
	}

	await saveContactCertificates(next);
	await refreshSmime();
}

export async function contactCertificateText(email: string, fingerprint: string): Promise<string> {
	const found = (await contactCertificates()).find((item) => item.email === email && item.certificate.fingerprint === fingerprint);
	if (!found) throw new Error(t("The certificate was not found"));
	return pem(found.certificate);
}

export async function ownCertificateText(fingerprint: string): Promise<string> {
	const found = (await ownCertificates()).find((item) => item.identity.certificate.fingerprint === fingerprint);
	if (!found) throw new Error(t("The certificate was not found"));
	return pem(found.identity.certificate);
}

function pem(certificate: Certificate): string {
	return `-----BEGIN CERTIFICATE-----\r\n${(toBase64(certificate.raw).match(/.{1,64}/gu) ?? []).join("\r\n")}\r\n-----END CERTIFICATE-----\r\n`;
}

function newest<T>(items: T[], certificate: (item: T) => Certificate): T | undefined {
	return [...items].sort((left, right) => certificate(right).notBefore.valueOf() - certificate(left).notBefore.valueOf())[0];
}

async function signingIdentity(address: string): Promise<StoredIdentity | undefined> {
	const now = new Date();
	const usable = (await ownCertificates()).filter(
		(item) =>
			item.identity.certificate.emails.includes(address) && validity(item.identity.certificate, now) === "Valid" && canSignWith(item.identity.certificate),
	);
	return newest(usable, (item) => item.identity.certificate)?.identity;
}

async function ownEncryptionCertificate(address: string): Promise<Certificate | undefined> {
	const now = new Date();
	const usable = (await ownCertificates()).filter(
		(item) =>
			item.identity.certificate.emails.includes(address) && validity(item.identity.certificate, now) === "Valid" && canEncryptTo(item.identity.certificate),
	);
	return newest(usable, (item) => item.identity.certificate)?.identity.certificate;
}

async function recipientCertificate(email: string): Promise<{ certificate: Certificate; authenticated: boolean } | undefined> {
	const mine = await ownEncryptionCertificate(email);
	if (mine) return { certificate: mine, authenticated: true };
	const now = new Date();
	const trusted = await roots();
	const usable: ContactCertificate[] = [];

	for (const contact of await contactCertificates()) {
		if (contact.email !== email || validity(contact.certificate, now) !== "Valid" || !canEncryptTo(contact.certificate)) continue;
		if (contact.trusted || (await validateChain(contact.certificate, contact.chain, trusted, now)).trusted) usable.push(contact);
	}

	const best = newest(usable, (item) => item.certificate);
	return best ? { certificate: best.certificate, authenticated: best.authenticated } : undefined;
}

export interface SmimeReadiness {
	hasCertificate: boolean;
	canSign: boolean;
	canEncrypt: boolean;
	missing: string[];
}

export async function smimeReadiness(address: string, recipients: string[]): Promise<SmimeReadiness> {
	const sender = address.toLowerCase();
	const signer = await signingIdentity(sender);
	const self = await ownEncryptionCertificate(sender);
	const missing: string[] = [];

	for (const email of new Set(recipients.map((item) => item.toLowerCase()))) {
		if (!(await recipientCertificate(email))) missing.push(email);
	}

	return { hasCertificate: keyring.smime.length > 0, canSign: signer !== undefined, canEncrypt: self !== undefined, missing };
}

function micalg(identity: StoredIdentity): string {
	const key = identity.key;
	return key.type === "rsa" || key.curve === "P-256" ? "sha-256" : key.curve === "P-384" ? "sha-384" : "sha-512";
}

async function signedParts(draft: EncryptedDraft): Promise<{ content: string; signature: Uint8Array<ArrayBuffer>; algorithm: string }> {
	if (keyring.protection === "locked") throw new Error(LOCKED);
	const identity = await signingIdentity(draft.from.address.toLowerCase());
	if (!identity)
		throw new Error(t("You have no valid S/MIME certificate for {address}. Import one under Settings or turn off signing", { address: draft.from.address }));
	const mime = buildMime(draft);
	const signature = await signData({ content: mime, identity, chain: identity.chain });
	return { content: latin1(mime), signature, algorithm: micalg(identity) };
}

export async function signDraft(draft: EncryptedDraft): Promise<SmimeBody> {
	const { content, signature, algorithm } = await signedParts(draft);
	return { type: "signed", data: toBase64(signature), content, micalg: algorithm };
}

export async function encryptDraftSmime(draft: EncryptedDraft, options: { selfOnly?: boolean } = {}): Promise<SmimeBody> {
	if (keyring.protection === "locked") throw new Error(LOCKED);
	const sender = draft.from.address.toLowerCase();
	const self = await ownEncryptionCertificate(sender);

	if (!self) {
		throw new Error(
			keyring.smime.length > 0
				? t("You have no valid S/MIME certificate for {address} that can encrypt", { address: draft.from.address })
				: t("Import your S/MIME certificate under Settings before sending encrypted mail"),
		);
	}

	const emails = options.selfOnly ? [] : [...new Set([...draft.to, ...draft.cc, ...draft.bcc].map((email) => email.toLowerCase()))];
	const recipients: Certificate[] = [self];
	const missing: string[] = [];
	let authenticated = true;

	for (const email of emails) {
		const found = await recipientCertificate(email);

		if (found) {
			recipients.push(found.certificate);
			authenticated &&= found.authenticated;
		} else {
			missing.push(email);
		}
	}

	if (missing.length > 0) {
		throw new Error(
			t("No S/MIME certificate was found for {missing}. Add their certificate under Settings or turn off encryption", { missing: missing.join(", ") }),
		);
	}

	let content: Uint8Array;

	if (options.selfOnly || !(await signingIdentity(sender))) {
		content = buildMime(draft);
	} else {
		const signed = await signedParts(draft);
		content = encoder.encode(smimeEntity({ type: "signed", data: toBase64(signed.signature), content: signed.content, micalg: signed.algorithm }));
	}

	try {
		const sealed = await encryptData({ content, recipients, authenticated });
		return { type: authenticated ? "auth-enveloped" : "enveloped", data: toBase64(sealed) };
	} finally {
		content.fill(0);
	}
}

export function smimeCandidate(type: string): boolean {
	return /^\s*application\/(?:x-)?pkcs7-mime/iu.test(type) || (/^\s*multipart\/signed/iu.test(type) && /application\/(?:x-)?pkcs7-signature/iu.test(type));
}

function signerLabel(certificate: Certificate | undefined, sender: string): string {
	if (!certificate) return "";
	return (sender && certificate.emails.includes(sender) ? sender : certificate.emails[0]) ?? certificate.commonName;
}

async function judge(result: SignedContent, sender: string, at: Date): Promise<{ signature: SignatureState; signers: SmimeSigner[] }> {
	const [own, contacts, trusted] = await Promise.all([ownCertificates(), contactCertificates(), roots()]);
	const signers: SmimeSigner[] = [];
	const learned: Array<{ certificate: Certificate; authenticated: boolean }> = [];

	for (const signer of result.signers) {
		const certificate = signer.certificate;
		const base = {
			algorithm: signer.algorithm,
			...(signer.signingTime && { signedAt: signer.signingTime.toISOString() }),
			...(certificate && { certificate: facts(certificate) }),
		};

		if (!certificate || signer.valid === null) {
			signers.push({ ...base, status: "unknown", reason: signer.reason ?? t("The signature could not be checked"), chain: [], trust: "none", canTrust: false });
			continue;
		}

		if (!signer.valid) {
			signers.push({
				...base,
				status: "invalid",
				reason: signer.reason ?? t("The signature does not match the message"),
				chain: [],
				trust: "none",
				canTrust: false,
			});
			continue;
		}

		const authenticated = supportsAuthenticated(signer.capabilities);
		const intermediates = result.certificates.filter((item) => item.ca);
		seen.set(certificate.fingerprint, { certificate, chain: intermediates, authenticated });
		if (seen.size > 200) seen.delete(seen.keys().next().value!);
		const when = signer.signingTime ?? at;
		const mine = own.some((item) => item.identity.certificate.fingerprint === certificate.fingerprint);
		const pinned = mine || contacts.some((item) => item.trusted && item.certificate.fingerprint === certificate.fingerprint);
		const known = contacts.filter((item) => item.certificate.fingerprint === certificate.fingerprint).flatMap((item) => item.chain);
		const chain = await validateChain(certificate, [...intermediates, ...known], trusted, when);
		const dates = validity(certificate, when);
		const names = chain.chain.slice(1).map((item) => item.commonName || item.organization || item.subjectName);
		const unusable = signer.weak
			? t("The signature uses SHA-1, which is no longer safe")
			: !canSignWith(certificate)
				? t("The certificate is not meant for signing mail")
				: "";
		const problem = unusable || (!chain.trusted && !(pinned && dates === "Valid") ? chain.reason : "");

		if (problem) {
			signers.push({ ...base, status: "untrusted", reason: problem, chain: names, trust: "none", canTrust: !unusable && dates === t("Valid") && !pinned });
			continue;
		}

		const matches = !sender || certificate.emails.includes(sender);
		signers.push({
			...base,
			status: matches ? "verified" : "mismatch",
			reason: matches ? "" : t("The certificate belongs to a different address than the sender"),
			chain: names,
			trust: chain.trusted ? "authority" : "you",
			canTrust: false,
		});
		if (!mine) learned.push({ certificate, authenticated });
	}

	const order = ["verified", "mismatch", "invalid", "untrusted", "unknown"] as const;
	const best = [...signers].sort((left, right) => order.indexOf(left.status) - order.indexOf(right.status))[0];
	const picked = best ? result.signers[signers.indexOf(best)]?.certificate : undefined;
	const signature: SignatureState = !best
		? NO_SIGNATURE
		: {
				status: best.status === "untrusted" ? "unknown" : best.status,
				signer: signerLabel(picked, sender) || best.certificate?.name || "",
				...(best.reason && { note: best.reason }),
			};
	void learn(learned, result.certificates).catch(() => undefined);
	return { signature, signers };
}

async function learn(found: Array<{ certificate: Certificate; authenticated: boolean }>, included: Certificate[]): Promise<void> {
	if (found.length === 0 || !keyring.loaded) return;
	const chain = included
		.filter((item) => item.ca)
		.slice(0, MAX_CHAIN)
		.map((item) => toBase64(item.raw));
	const now = new Date().toISOString();
	let next = keyring.certificates;

	for (const { certificate, authenticated } of found) {
		if (!canEncryptTo(certificate)) continue;
		const encoded = toBase64(certificate.raw);

		for (const email of certificate.emails.slice(0, 5)) {
			const existing = next.find((item) => sameContact(item, email, encoded));

			if (!existing) {
				next = [...next, { email, certificate: encoded, chain, source: "message", trusted: false, authenticated, addedAt: now }];
			} else if (existing.authenticated !== authenticated) {
				next = next.map((item) => (item === existing ? { ...item, authenticated } : item));
			}
		}
	}

	if (next === keyring.certificates) return;

	if (next.length > MAX_CONTACTS) {
		const kept = new Set(next.slice(keyring.certificates.length));
		const spare = next.filter((item) => item.source === "message" && !item.trusted && !kept.has(item)).slice(0, next.length - MAX_CONTACTS);
		next = next.filter((item) => !spare.includes(item));
		if (next.length > MAX_CONTACTS) return;
	}

	await saveContactCertificates(next);
	if (smime.ready) await refreshSmime();
}

interface Opened {
	mime?: Uint8Array;
	signature: SignatureState;
	details: SmimeDetails;
	decrypted: boolean;
	locked?: { reason: string; needsUnlock?: boolean; needsKey?: boolean };
}

function better(left: SignatureState, right: SignatureState): SignatureState {
	const order = ["verified", "mismatch", "invalid", "unknown", "none"];
	return order.indexOf(right.status) < order.indexOf(left.status) ? right : left;
}

async function openEntity(raw: Uint8Array, sender: string, at: Date, depth: number): Promise<Opened | null> {
	const text = latin1(raw);
	const { headers, body } = headerBlock(text);
	const type = contentType(headers);
	if (!smimeCandidate(type) || depth > MAX_DEPTH) return null;

	const descend = async (inner: Uint8Array, current: Opened): Promise<Opened> => {
		const nested = await openEntity(inner, sender, at, depth + 1);
		if (!nested) return { ...current, mime: inner };
		if (nested.mime !== inner) inner.fill(0);
		return {
			...(nested.mime && { mime: nested.mime }),
			signature: better(current.signature, nested.signature),
			details: { ...nested.details, ...current.details, signers: [...current.details.signers, ...nested.details.signers] },
			decrypted: current.decrypted || nested.decrypted,
			...(nested.locked && { locked: nested.locked }),
		};
	};

	if (/^\s*multipart\/signed/iu.test(type)) {
		const marker = typeParameter(type, "boundary");
		const parts = marker ? multipartParts(text, body, marker) : [];
		if (parts.length < 2) return null;
		const signed = canonical(text.slice(parts[0]!.start, parts[0]!.end));
		const verified = await verifySigned(fromLatin1(partBody(text, parts[1]!)), signed, await knownCertificates());
		const judged = await judge(verified, sender, at);
		return descend(signed, { signature: judged.signature, details: { signers: judged.signers }, decrypted: false });
	}

	const cms = fromLatin1(partBody(text, { start: 0, end: text.length }));
	const kind = cmsKind(cms);

	if (kind === "signed") {
		const verified = await verifySigned(cms, undefined, await knownCertificates());
		if (!verified.content) return null;
		const judged = await judge(verified, sender, at);
		return descend(verified.content, { signature: judged.signature, details: { signers: judged.signers }, decrypted: false });
	}

	if (kind !== "enveloped" && kind !== "auth-enveloped") return null;
	const blank = { signature: NO_SIGNATURE, details: { signers: [] }, decrypted: false };
	if (keyring.protection === "locked") return { ...blank, locked: { reason: t("Unlock your keys to read this message"), needsUnlock: true } };
	const own = await ownCertificates();
	if (own.length === 0)
		return {
			...blank,
			locked: { reason: t("Import your S/MIME certificate under Settings to read this message"), ...(keyring.deviceOnly && { needsKey: true }) },
		};

	try {
		const opened = await decryptEnveloped(
			cms,
			own.map((item) => item.identity),
		);
		return await descend(opened.content, {
			signature: NO_SIGNATURE,
			details: {
				signers: [],
				cipher: opened.cipher,
				authenticated: opened.authenticated,
				keyAlgorithm: opened.keyAlgorithm,
				recipient: facts(opened.recipient),
			},
			decrypted: true,
		});
	} catch (error) {
		const reason =
			error instanceof NotRecipientError
				? t("This message was encrypted for a certificate that is not on this device")
				: error instanceof Error
					? error.message
					: t("The message could not be decrypted");
		return { ...blank, locked: { reason, ...(error instanceof NotRecipientError && keyring.deviceOnly && { needsKey: true }) } };
	}
}

async function knownCertificates(): Promise<Certificate[]> {
	const [own, contacts] = await Promise.all([ownCertificates(), contactCertificates()]);
	return [...own.map((item) => item.identity.certificate), ...contacts.map((item) => item.certificate)];
}

export async function openSmime(source: SmimeSource): Promise<ProtectedContent | null> {
	let opened: Opened | null;

	try {
		opened = await openEntity(source.raw, source.sender.toLowerCase(), source.date ?? new Date(), 0);
	} catch {
		return null;
	}

	if (!opened) return null;

	if (opened.locked) {
		return { state: { kind: "locked", signature: NO_SIGNATURE, smime: opened.details, ...opened.locked } };
	}

	const state: PgpState = { kind: opened.decrypted ? "decrypted" : "signed", signature: opened.signature, smime: opened.details };
	return { state, ...(opened.mime && { mime: opened.mime }) };
}
