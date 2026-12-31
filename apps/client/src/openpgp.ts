import { t } from "./i18n.ts";
import {
	autocryptHeader,
	autocryptKey,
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
	signDetached,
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
import type { PasswordKdfParameters, VaultObjectDescriptor, VaultRegistration } from "@rabbitmail/protocol";
import {
	VaultAuthenticationError,
	decryptVaultObject,
	derivePassphraseKey,
	encryptVaultObject,
	isPassphraseEnvelope,
	openWithPassphraseKey,
	passphraseKdf,
	sealWithPassphraseKey,
	type PassphraseEnvelope,
	type UnlockedVault,
} from "@rabbitmail/vault";
import { ApiError, getVaultObject, lookupPublicKey, putVaultObject } from "./api.ts";
import type { PgpSignedBody } from "./mime-compose.ts";
import type { SmimeDetails } from "./smime.ts";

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
	note?: string;
	evidence?: Array<Omit<SignatureResult, "signer"> & { signerEmail?: string; matchesSender: boolean | null }>;
}

export interface PgpState {
	kind: "decrypted" | "signed" | "locked";
	signature: SignatureState;
	decryptionKey?: KeyUse;
	reason?: string;
	needsUnlock?: boolean;
	needsKey?: boolean;
	smime?: SmimeDetails;
}

export type KeyStoreKind = "private" | "contacts";

export interface DeviceKeys {
	read(key: Uint8Array): Promise<unknown>;
	write(key: Uint8Array, value: unknown): Promise<void>;
	clear(): Promise<void>;
}

export interface ListedKey {
	key: PgpKey;
	summary: KeySummary;
	addedAt: string;
}

export interface KeyStore {
	id: string;
	passphrase: boolean;
	device?: DeviceKeys;
	read(kind: KeyStoreKind): Promise<unknown>;
	write(kind: KeyStoreKind, value: unknown): Promise<void>;
	lookup?(email: string): Promise<{ key: string | Uint8Array | null; source: "local" | "wkd" | null }>;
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

export interface StoredCertificateKey {
	key: string;
	certificates: string[];
	addedAt: string;
}

export interface StoredContactCertificate {
	email: string;
	certificate: string;
	chain: string[];
	source: "imported" | "message";
	trusted: boolean;
	authenticated: boolean;
	addedAt: string;
}

interface DeviceRecord {
	document: unknown;
	fingerprints: string[];
	unbacked: string[];
}

const PRIVATE_KEYS: VaultObjectDescriptor = { accountId: "openpgp", objectId: "private-keys", purpose: "private-key" };
const CONTACT_KEYS: VaultObjectDescriptor = { accountId: "openpgp", objectId: "contact-keys", purpose: "public-key" };
const DESCRIPTORS: Record<KeyStoreKind, VaultObjectDescriptor> = { private: PRIVATE_KEYS, contacts: CONTACT_KEYS };
const KEYRING_PURPOSE = "openpgp keys";
const MAX_KEY_TEXT = 1024 * 1024;
const LOCKED = t("Unlock your OpenPGP keys first");
const NEEDS_PASSPHRASE = t("Choose a passphrase for your OpenPGP keys first");
const NOT_LOADED = t("Your OpenPGP keys are not loaded");
const UNREADABLE = t("Your OpenPGP keys are stored in a form this version of the app cannot read");
const NO_DEVICE_STORAGE = t("Private keys cannot be kept on this device, because its storage is not available");
const CHANGED = t("Your OpenPGP keys were changed on another device and were loaded again. Check them and try once more");
export const MIN_KEY_PASSPHRASE = 10;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const keyring = {
	own: [] as OwnKey[],
	contacts: [] as ContactKey[],
	loaded: false,
	error: "",
	protection: "none" as "none" | "locked" | "unlocked",
	passphraseRequired: false,
	deviceOnly: false,
	deviceCapable: false,
	unbacked: [] as string[],
	smime: [] as StoredCertificateKey[],
	certificates: [] as StoredContactCertificate[],
};

interface VaultStore extends KeyStore {
	serverUrl: string;
	vault: UnlockedVault;
	registration: VaultRegistration;
}

let loading: Promise<void> | undefined;
let store: KeyStore | undefined;
let vaultStore: VaultStore | undefined;
let sealed: PassphraseEnvelope | undefined;
let lock: { kdf: PasswordKdfParameters; key: Uint8Array } | undefined;
let listed: ListedKey[] = [];
let storageKey: Uint8Array | undefined;
let heldOnDevice: string[] = [];

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function fromBase64Url(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/u.test(text)) throw new TypeError(t("The key is invalid"));
	const binary = atob(text.replace(/-/gu, "+").replace(/_/gu, "/"));
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

async function recordId(descriptor: VaultObjectDescriptor): Promise<string> {
	return toBase64Url(
		new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([descriptor.accountId, descriptor.objectId, descriptor.purpose])))),
	);
}

function vaultKeyStore(serverUrl: string, vault: UnlockedVault, registration: VaultRegistration, passphrase: boolean, device?: DeviceKeys): VaultStore {
	const created: VaultStore = {
		id: `vault:${serverUrl}:${vault.keyId}`,
		passphrase,
		...(device && { device }),
		serverUrl,
		vault,
		registration,
		async read(kind) {
			let stored;

			try {
				stored = await getVaultObject(serverUrl, await recordId(DESCRIPTORS[kind]));
			} catch (error) {
				if (error instanceof ApiError && error.status === 404) return null;
				throw error;
			}

			const plaintext = await decryptVaultObject(vault, stored.object);

			try {
				return JSON.parse(decoder.decode(plaintext));
			} finally {
				plaintext.fill(0);
			}
		},
		async write(kind, value) {
			const plaintext = encoder.encode(JSON.stringify(value));

			try {
				await putVaultObject(serverUrl, await encryptVaultObject(created.registration, DESCRIPTORS[kind], plaintext));
			} finally {
				plaintext.fill(0);
			}
		},
		lookup: (email) => lookupPublicKey(serverUrl, email),
	};
	return created;
}

const isText = (value: unknown): value is string => typeof value === "string";

function storedSmime(value: unknown): StoredCertificateKey[] {
	const list = (value as { smime?: unknown } | null)?.smime;
	if (!Array.isArray(list)) return [];
	return (list as Array<Partial<StoredCertificateKey> | null>).filter(
		(item): item is StoredCertificateKey =>
			item !== null &&
			isText(item.key) &&
			isText(item.addedAt) &&
			Array.isArray(item.certificates) &&
			item.certificates.length > 0 &&
			item.certificates.every(isText),
	);
}

function storedCertificates(value: unknown): StoredContactCertificate[] {
	const list = (value as { certificates?: unknown } | null)?.certificates;
	if (!Array.isArray(list)) return [];
	return (list as Array<Partial<StoredContactCertificate> | null>).filter(
		(item): item is StoredContactCertificate =>
			item !== null &&
			isText(item.email) &&
			isText(item.certificate) &&
			isText(item.addedAt) &&
			Array.isArray(item.chain) &&
			item.chain.every(isText) &&
			(item.source === "imported" || item.source === "message") &&
			typeof item.trusted === "boolean" &&
			typeof item.authenticated === "boolean",
	);
}

function storedKeys<T>(value: unknown): T[] {
	const keys = (value as { keys?: unknown } | null)?.keys;
	return Array.isArray(keys) ? (keys as T[]) : [];
}

async function ownFrom(stored: StoredOwnKey[]): Promise<OwnKey[]> {
	const own: OwnKey[] = [];

	for (const item of stored) {
		const key = await readKey(item.armored).catch(() => null);
		if (key && hasSecret(key) && !isLocked(key)) own.push({ key, summary: summarize(key), addedAt: item.addedAt });
	}

	return own;
}

function fingerprints(items: Array<{ summary: KeySummary }>): string[] {
	return items.map((item) => item.summary.fingerprint);
}

export function missingKeys(): ListedKey[] {
	if (!keyring.deviceOnly) return [];
	const held = new Set(keyring.protection === "locked" ? heldOnDevice : fingerprints(keyring.own));
	return listed.filter((item) => !held.has(item.summary.fingerprint));
}

async function listedFrom(stored: StoredOwnKey[]): Promise<ListedKey[]> {
	const found: ListedKey[] = [];

	for (const item of stored) {
		const key = await readKey(item.armored).catch(() => null);
		if (key && !hasSecret(key)) found.push({ key, summary: summarize(key), addedAt: item.addedAt });
	}

	return found;
}

function deviceMode(value: unknown): boolean {
	return (value as { device?: unknown } | null)?.device === true;
}

function storageKeyFrom(value: unknown): Uint8Array {
	const text = (value as { storageKey?: unknown } | null)?.storageKey;

	try {
		const key = typeof text === "string" ? fromBase64Url(text) : undefined;
		if (key?.length === 32) return key;
	} catch {
		throw new Error(UNREADABLE);
	}

	throw new Error(UNREADABLE);
}

function deviceRecord(value: unknown): DeviceRecord | null {
	const record = value as Partial<DeviceRecord> | null;
	if (!record || typeof record !== "object" || !Array.isArray(record.fingerprints)) return null;
	const texts = (list: unknown): string[] => (Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : []);
	return { document: record.document ?? null, fingerprints: texts(record.fingerprints), unbacked: texts(record.unbacked) };
}

function listedDocument(items: ListedKey[], key: Uint8Array): unknown {
	return {
		version: 3,
		device: true,
		storageKey: toBase64Url(key),
		keys: items.map((item): StoredOwnKey => ({ armored: exportPublicKey(item.key), addedAt: item.addedAt })),
	};
}

async function listedKey(item: OwnKey): Promise<ListedKey> {
	const key = await publicOnly(item.key);
	return { key, summary: summarize(key), addedAt: item.addedAt };
}

function reload(): never {
	const active = store;
	const vault = vaultStore;
	resetKeyring();
	store = active;
	vaultStore = vault;
	throw new Error(CHANGED);
}

async function stillOnServer(): Promise<void> {
	if (deviceMode(await store!.read("private"))) reload();
}

async function freshList(): Promise<ListedKey[]> {
	const current = await store!.read("private");
	const known = storageKey;
	if (!known || !deviceMode(current)) reload();
	const key = storageKeyFrom(current);
	if (key.some((byte, index) => byte !== known[index])) reload();
	return listedFrom(storedKeys<StoredOwnKey>(current));
}

async function privateDocument(needsPassphrase: boolean): Promise<{ document: unknown; envelope?: PassphraseEnvelope }> {
	const stored: StoredOwnKey[] = [];
	for (const item of keyring.own) stored.push({ armored: await exportPrivateKey(item.key), addedAt: item.addedAt });

	const smime = keyring.smime;

	if (!lock) {
		if (needsPassphrase && (stored.length > 0 || smime.length > 0)) throw new Error(NEEDS_PASSPHRASE);
		return { document: { version: 1, keys: stored, ...(smime.length > 0 && { smime }) } };
	}

	const plaintext = encoder.encode(JSON.stringify({ keys: stored, ...(smime.length > 0 && { smime }) }));

	try {
		const envelope = await sealWithPassphraseKey(plaintext, lock.key, lock.kdf, KEYRING_PURPOSE);
		return { document: { version: 2, sealed: envelope }, envelope };
	} finally {
		plaintext.fill(0);
	}
}

async function saveOwn(): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(NOT_LOADED);
	if (sealed && !lock) throw new Error(LOCKED);
	const { document, envelope } = await privateDocument(store.passphrase && !keyring.deviceOnly);

	if (keyring.deviceOnly) {
		if (!store.device || !storageKey) throw new Error(NO_DEVICE_STORAGE);
		const record: DeviceRecord = { document, fingerprints: fingerprints(keyring.own), unbacked: keyring.unbacked };
		await store.device.write(storageKey, record);
	} else {
		await stillOnServer();
		await store.write("private", document);
	}

	if (envelope) sealed = envelope;
}

async function updateListed(add: OwnKey[], remove: string[]): Promise<void> {
	if (!store || !storageKey) throw new Error(NO_DEVICE_STORAGE);
	const current = await freshList();
	const known = new Set(fingerprints(current));

	if (add.every((item) => known.has(item.summary.fingerprint)) && !remove.some((fingerprint) => known.has(fingerprint))) {
		listed = current;
		return;
	}

	const changed = new Set([...remove, ...fingerprints(add)]);
	const next = current.filter((item) => !changed.has(item.summary.fingerprint));
	for (const item of add) next.push(await listedKey(item));
	await store.write("private", listedDocument(next, storageKey));
	listed = next;
}

async function saveKeys(add: OwnKey[], remove: string[]): Promise<void> {
	if (!keyring.deviceOnly) return saveOwn();
	const device = store?.device;
	if (!device || !storageKey) throw new Error(NO_DEVICE_STORAGE);
	const key = Uint8Array.from(storageKey);
	const previous = await device.read(key);
	await saveOwn();

	try {
		await updateListed(add, remove);
	} catch (error) {
		await (previous === null ? device.clear() : device.write(key, previous)).catch(() => undefined);
		throw error;
	}
}

function restore(own: OwnKey[], unbacked: string[]): void {
	if (!keyring.loaded) return;
	keyring.own = own;
	keyring.unbacked = unbacked;
}

async function saveContacts(): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(NOT_LOADED);
	await store.write("contacts", {
		version: 1,
		keys: keyring.contacts.map((item): StoredContactKey => ({
			email: item.email,
			armored: exportPublicKey(item.key),
			source: item.source,
			addedAt: item.addedAt,
		})),
		...(keyring.certificates.length > 0 && { certificates: keyring.certificates }),
	});
}

export async function saveCertificateKeys(next: StoredCertificateKey[]): Promise<void> {
	writable();
	const previous = keyring.smime;
	keyring.smime = next;

	try {
		await saveOwn();
	} catch (error) {
		if (keyring.loaded) keyring.smime = previous;
		throw error;
	}
}

export async function saveContactCertificates(next: StoredContactCertificate[]): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(NOT_LOADED);
	const previous = keyring.certificates;
	keyring.certificates = next;

	try {
		await saveContacts();
	} catch (error) {
		if (keyring.loaded) keyring.certificates = previous;
		throw error;
	}
}

async function load(active: KeyStore): Promise<void> {
	const [privateKeys, contacts] = await Promise.all([active.read("private"), active.read("contacts")]);
	const deviceOnly = deviceMode(privateKeys);
	const key = deviceOnly ? storageKeyFrom(privateKeys) : undefined;
	const published = deviceOnly ? await listedFrom(storedKeys<StoredOwnKey>(privateKeys)) : [];
	const record = key && active.device ? deviceRecord(await active.device.read(key)) : null;
	const document = deviceOnly ? (record?.document ?? null) : privateKeys;
	const envelope = (document as { sealed?: unknown } | null)?.sealed;

	if (envelope !== undefined && !isPassphraseEnvelope(envelope)) {
		throw new Error(UNREADABLE);
	}

	const own = isPassphraseEnvelope(envelope) ? [] : await ownFrom(storedKeys<StoredOwnKey>(document));
	const smime = isPassphraseEnvelope(envelope) ? [] : storedSmime(document);
	const contactKeys: ContactKey[] = [];

	for (const item of storedKeys<StoredContactKey>(contacts)) {
		const key = await readKey(item.armored).catch(() => null);
		if (key) contactKeys.push({ email: item.email, key, summary: summarize(key), source: item.source, addedAt: item.addedAt });
	}

	if (store !== active) {
		for (const item of own) lockKey(item.key);
		return;
	}

	sealed = isPassphraseEnvelope(envelope) ? envelope : undefined;
	listed = published;
	storageKey = key;
	heldOnDevice = record?.fingerprints ?? [];
	keyring.own = own;
	keyring.smime = smime;
	keyring.contacts = contactKeys;
	keyring.certificates = storedCertificates(contacts);
	keyring.protection = sealed ? "locked" : "none";
	keyring.passphraseRequired = active.passphrase && !deviceOnly;
	keyring.deviceOnly = deviceOnly;
	keyring.deviceCapable = active.device !== undefined;
	keyring.unbacked = (record?.unbacked ?? []).filter((fingerprint) => heldOnDevice.includes(fingerprint));
	keyring.loaded = true;
	keyring.error = "";
}

function begin(active: KeyStore): Promise<void> {
	loading ??= load(active).catch((error: unknown) => {
		loading = undefined;
		keyring.error = error instanceof Error ? error.message : t("Your OpenPGP keys could not be loaded");
		throw error;
	});
	return loading;
}

export function startKeyring(serverUrl: string, vault: UnlockedVault, registration: VaultRegistration, passphrase = false, device?: DeviceKeys): Promise<void> {
	if (store && store === vaultStore && vaultStore.vault === vault && vaultStore.serverUrl === serverUrl) {
		vaultStore.registration = registration;
		vaultStore.passphrase = passphrase;
		keyring.passphraseRequired = passphrase && !keyring.deviceOnly;
	} else {
		resetKeyring();
		vaultStore = vaultKeyStore(serverUrl, vault, registration, passphrase, device);
		store = vaultStore;
	}

	return begin(store);
}

export function startStoredKeyring(active: KeyStore): Promise<void> {
	if (store?.id !== active.id) {
		resetKeyring();
		store = active;
	}

	return begin(store);
}

export function resetKeyring(): void {
	for (const item of keyring.own) lockKey(item.key);
	lock?.key.fill(0);
	lock = undefined;
	sealed = undefined;
	keyring.own = [];
	keyring.smime = [];
	keyring.contacts = [];
	keyring.certificates = [];
	keyring.loaded = false;
	keyring.error = "";
	keyring.protection = "none";
	keyring.passphraseRequired = false;
	keyring.deviceOnly = false;
	keyring.deviceCapable = false;
	keyring.unbacked = [];
	listed = [];
	storageKey = undefined;
	heldOnDevice = [];
	loading = undefined;
	store = undefined;
	vaultStore = undefined;
	lookedUp.clear();
}

async function openSealed(key: Uint8Array): Promise<void> {
	const envelope = sealed;
	if (!envelope) throw new Error(t("Your OpenPGP keys are not protected with a passphrase"));
	const plaintext = await openWithPassphraseKey(envelope, key, KEYRING_PURPOSE);

	try {
		const opened: unknown = JSON.parse(decoder.decode(plaintext));
		const own = await ownFrom(storedKeys<StoredOwnKey>(opened));

		if (sealed !== envelope) {
			for (const item of own) lockKey(item.key);
			throw new Error(t("Your OpenPGP keys changed. Try again"));
		}

		keyring.own = own;
		keyring.smime = storedSmime(opened);
		lock = { kdf: envelope.kdf, key };
		keyring.protection = "unlocked";
	} finally {
		plaintext.fill(0);
	}
}

export async function unlockKeyring(passphrase: string): Promise<void> {
	if (keyring.protection !== "locked" || !sealed) return;
	const key = await derivePassphraseKey(passphrase, sealed.kdf);

	try {
		await openSealed(key);
	} catch (error) {
		key.fill(0);
		throw error instanceof VaultAuthenticationError ? new Error(t("The passphrase is not correct")) : error;
	}
}

export async function unlockKeyringWithKey(text: string): Promise<boolean> {
	if (keyring.protection !== "locked") return false;
	let key: Uint8Array;

	try {
		key = fromBase64Url(text);
	} catch {
		return false;
	}

	try {
		await openSealed(key);
		return true;
	} catch {
		key.fill(0);
		return false;
	}
}

export function keyringUnlockKey(): string | null {
	return lock ? toBase64Url(lock.key) : null;
}

export async function setKeyringPassphrase(passphrase: string): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(t("Unlock your mailbox first"));
	if (keyring.protection === "locked") throw new Error(LOCKED);
	if (passphrase.length < MIN_KEY_PASSPHRASE) throw new Error(t("Use a passphrase of at least {length} characters", { length: MIN_KEY_PASSPHRASE }));
	const kdf = passphraseKdf();
	const next = { kdf, key: await derivePassphraseKey(passphrase, kdf) };
	const previous = lock;
	lock = next;

	try {
		await saveOwn();
	} catch (error) {
		lock = previous;
		next.key.fill(0);
		throw error;
	}

	previous?.key.fill(0);
	keyring.protection = "unlocked";
}

export async function clearKeyringPassphrase(): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(t("Unlock your mailbox first"));
	if (keyring.protection === "locked") throw new Error(LOCKED);
	if (store.passphrase && !keyring.deviceOnly) throw new Error(t("This mailbox keeps its OpenPGP keys behind a passphrase"));
	const previous = { lock, sealed };
	lock = undefined;
	sealed = undefined;

	try {
		await saveOwn();
	} catch (error) {
		lock = previous.lock;
		sealed = previous.sealed;
		throw error;
	}

	previous.lock?.key.fill(0);
	keyring.protection = "none";
}

export async function forgetProtectedKeys(): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(t("Unlock your mailbox first"));

	if (keyring.deviceOnly) {
		await store.device?.clear();
	} else {
		await stillOnServer();
		await store.write("private", { version: 1, keys: [] });
	}

	for (const item of keyring.own) lockKey(item.key);
	lock?.key.fill(0);
	lock = undefined;
	sealed = undefined;
	heldOnDevice = [];
	keyring.own = [];
	keyring.smime = [];
	keyring.unbacked = [];
	keyring.protection = "none";
}

export async function keepKeysOnDevice(): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(t("Unlock your mailbox first"));
	if (keyring.deviceOnly) return;
	if (keyring.protection === "locked") throw new Error(LOCKED);
	const device = store.device;
	if (!device) throw new Error(NO_DEVICE_STORAGE);
	await stillOnServer();
	const key = crypto.getRandomValues(new Uint8Array(32));
	const next: ListedKey[] = [];
	for (const item of keyring.own) next.push(await listedKey(item));
	const { document, envelope } = await privateDocument(false);
	const record: DeviceRecord = { document, fingerprints: fingerprints(keyring.own), unbacked: [] };
	await device.write(key, record);

	try {
		await store.write("private", listedDocument(next, key));
	} catch (error) {
		await device.clear().catch(() => undefined);
		throw error;
	}

	if (envelope) sealed = envelope;
	listed = next;
	storageKey = key;
	heldOnDevice = record.fingerprints;
	keyring.unbacked = [];
	keyring.deviceOnly = true;
	keyring.passphraseRequired = false;
}

export async function storeKeysOnServer(): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(t("Unlock your mailbox first"));
	if (!keyring.deviceOnly) return;
	if (keyring.protection === "locked") throw new Error(LOCKED);
	listed = await freshList();

	if (missingKeys().length > 0) {
		throw new Error(t("Import the private key of every key in the list on this device first, or remove the keys you no longer use"));
	}

	const { document, envelope } = await privateDocument(store.passphrase);
	await store.write("private", document);
	await store.device?.clear().catch(() => undefined);
	if (envelope) sealed = envelope;
	listed = [];
	storageKey = undefined;
	heldOnDevice = [];
	keyring.unbacked = [];
	keyring.deviceOnly = false;
	keyring.passphraseRequired = store.passphrase;
}

export async function markKeyBackedUp(fingerprint: string): Promise<void> {
	if (!keyring.unbacked.includes(fingerprint)) return;
	const previous = keyring.unbacked;
	keyring.unbacked = previous.filter((entry) => entry !== fingerprint);

	try {
		await saveOwn();
	} catch (error) {
		restore(keyring.own, previous);
		throw error;
	}
}

function writable(): void {
	if (!store || !keyring.loaded) throw new Error(NOT_LOADED);
	if (keyring.protection === "locked") throw new Error(LOCKED);
	if (keyring.deviceOnly && !store.device) throw new Error(NO_DEVICE_STORAGE);
	if (store.passphrase && !keyring.deviceOnly && !lock) throw new Error(NEEDS_PASSPHRASE);
}

export async function createOwnKey(name: string, email: string, profile: KeyProfile): Promise<OwnKey> {
	writable();
	const generated = await generateKey({ name, email, profile });
	const item = { key: generated.key, summary: summarize(generated.key), addedAt: new Date().toISOString() };
	const previous = keyring.own;
	const unbacked = keyring.unbacked;
	keyring.own = [...previous, item];
	if (keyring.deviceOnly) keyring.unbacked = [...unbacked, item.summary.fingerprint];

	try {
		await saveKeys([item], []);
	} catch (error) {
		restore(previous, unbacked);
		throw error;
	}

	return item;
}

export async function importOwnKeys(text: string, passphrase: string): Promise<OwnKey[]> {
	writable();
	if (text.length > MAX_KEY_TEXT) throw new Error(t("The key file is too large"));
	const keys = await readKeys(text);

	if (keys.length === 0) throw new Error(t("No OpenPGP key was found"));
	if (keys.some((key) => !hasSecret(key))) throw new Error(t("This is a public key. Add it under contact keys instead"));

	for (const key of keys) {
		if (isLocked(key)) {
			try {
				await unlockKey(key, passphrase);
			} catch (error) {
				for (const unlocked of keys) lockKey(unlocked);
				throw error instanceof Error && /passphrase|decrypt|integrity/iu.test(error.message) ? new Error(t("The passphrase is not correct")) : error;
			}
		}
	}

	const now = new Date().toISOString();
	const added = keys.map((key) => ({ key, summary: summarize(key), addedAt: now }));
	const previous = keyring.own;
	const unbacked = keyring.unbacked;
	const replaced = new Set(fingerprints(added));
	keyring.own = [...previous.filter((item) => !replaced.has(item.summary.fingerprint)), ...added];
	keyring.unbacked = unbacked.filter((fingerprint) => !replaced.has(fingerprint));

	try {
		await saveKeys(added, []);
	} catch (error) {
		restore(previous, unbacked);
		throw error;
	}

	for (const item of previous) {
		if (replaced.has(item.summary.fingerprint)) lockKey(item.key);
	}

	return added;
}

export async function removeOwnKey(fingerprint: string): Promise<void> {
	if (!store || !keyring.loaded) throw new Error(NOT_LOADED);
	const onDevice = keyring.protection === "locked" ? heldOnDevice.includes(fingerprint) : keyring.own.some((item) => item.summary.fingerprint === fingerprint);

	if (keyring.deviceOnly && !onDevice) {
		await updateListed([], [fingerprint]);
		return;
	}

	if (keyring.protection === "locked") throw new Error(LOCKED);
	const previous = keyring.own;
	const unbacked = keyring.unbacked;
	const removed = previous.filter((item) => item.summary.fingerprint === fingerprint);
	keyring.own = previous.filter((item) => item.summary.fingerprint !== fingerprint);
	keyring.unbacked = unbacked.filter((entry) => entry !== fingerprint);

	try {
		await saveKeys([], [fingerprint]);
	} catch (error) {
		restore(previous, unbacked);
		throw error;
	}

	for (const item of removed) lockKey(item.key);
}

export function ownKey(fingerprint: string): OwnKey | undefined {
	return keyring.own.find((item) => item.summary.fingerprint === fingerprint);
}

export function publicKeyText(fingerprint: string): string {
	const item = ownKey(fingerprint) ?? listed.find((entry) => entry.summary.fingerprint === fingerprint);
	if (!item) throw new Error(t("The key was not found"));
	return exportPublicKey(item.key);
}

export async function privateKeyBackup(passphrase: string): Promise<string> {
	if (keyring.protection === "locked") throw new Error(LOCKED);
	if (keyring.own.length === 0) throw new Error(t("There is no private key to back up"));
	if (passphrase.length < 8) throw new Error(t("Use a passphrase of at least 8 characters to protect the backup"));
	const blocks: string[] = [];
	for (const item of keyring.own) blocks.push(await exportPrivateKey(item.key, passphrase));
	return blocks.join("\n");
}

export async function protectedPrivateKey(fingerprint: string, passphrase: string): Promise<string> {
	const item = ownKey(fingerprint);
	if (!item) throw new Error(t("The key was not found"));
	if (passphrase.length < 8) throw new Error(t("Use a passphrase of at least 8 characters to protect the exported key"));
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
	if (text.length > MAX_KEY_TEXT) throw new Error(t("The key file is too large"));
	const keys = await readKeys(text);
	if (keys.length === 0) throw new Error(t("No OpenPGP key was found"));
	const previous = keyring.contacts;
	const added: ContactKey[] = [];

	for (const key of keys) {
		const shared = await publicOnly(key);
		const emails = summarize(shared).emails;
		if (emails.length === 0) throw new Error(t("The key does not name an email address"));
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
	if (!item) throw new Error(t("The key was not found"));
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

			const lookup = store?.lookup;

			if (known || !lookup) {
				found.set(email, known ?? null);
				return;
			}

			if (Date.now() - (lookedUp.get(email) ?? 0) < 60_000) {
				found.set(email, null);
				return;
			}

			lookedUp.set(email, Date.now());

			try {
				const result = await lookup(email);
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

function signsFor(item: { key: PgpKey; summary: KeySummary }, email: string): boolean {
	return !item.summary.revoked && !item.summary.expired && item.summary.emails.includes(email) && signingKeys(item.key).length > 0;
}

export function canSignWithKey(address: string): boolean {
	const email = address.trim().toLowerCase();
	const held = keyring.protection === "locked" ? listed.filter((item) => !keyring.deviceOnly || heldOnDevice.includes(item.summary.fingerprint)) : keyring.own;
	return held.some((item) => signsFor(item, email));
}

export async function signDraftOpenPgp(draft: EncryptedDraft): Promise<PgpSignedBody> {
	if (keyring.protection === "locked") throw new Error(LOCKED);
	const email = draft.from.address.toLowerCase();
	const candidates = keyring.own.filter((item) => signsFor(item, email));
	const signer = (newest(candidates.filter((item) => item.summary.version === 4)) ?? newest(candidates))?.key;

	if (!signer) {
		throw new Error(
			t("You have no OpenPGP key for {address} that can sign. Create or import one under Settings or turn off signing", { address: draft.from.address }),
		);
	}

	const mime = buildMime(draft);
	return { content: latin1(mime), signature: await signDetached(mime, signer), micalg: "pgp-sha512" };
}

export async function encryptDraft(draft: EncryptedDraft, options: { selfOnly?: boolean } = {}): Promise<string> {
	if (keyring.protection === "locked") throw new Error(LOCKED);
	const everyone = options.selfOnly ? { to: [], cc: [], bcc: [] } : draft;
	const visible = [...new Set([...everyone.to, ...everyone.cc].map((email) => email.toLowerCase()))];
	const hidden = [...new Set(everyone.bcc.map((email) => email.toLowerCase()))].filter((email) => !visible.includes(email));
	const keys = await findRecipientKeys([...visible, ...hidden]);
	const missing = [...keys].filter(([, key]) => !key).map(([email]) => email);

	if (missing.length > 0) {
		throw new Error(t("No OpenPGP key was found for {missing}. Add their key under Settings or turn off encryption", { missing: missing.join(", ") }));
	}

	const recipientKeys = visible.map((email) => keys.get(email)!);
	const hiddenKeys = hidden.map((email) => keys.get(email)!);
	const needsV4 = [...recipientKeys, ...hiddenKeys].some((key) => !supportsSeipdV2(key));
	const address = draft.from.address.toLowerCase();
	const self = selfKeyFor(address, needsV4);
	const signer = signingKeyFor(address, needsV4);

	if (!self || !signer) {
		throw new Error(
			keyring.own.length > 0
				? t("A recipient uses an older OpenPGP app that cannot read post quantum messages. Create a Curve25519 key under Settings to write to them")
				: missingKeys().length > 0
					? t("Import your private key on this device under Settings before sending encrypted mail")
					: t("Create or import your own OpenPGP key under Settings before sending encrypted mail"),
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

export function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

export function wrapped(bytes: Uint8Array): string {
	return (base64(bytes).match(/.{1,76}/gu) ?? []).join("\r\n");
}

function parameter(name: string, value: string): string {
	if (/^[\x20-\x7e]*$/u.test(value)) return `${name}="${value.replace(/["\\]/gu, "\\$&")}"`;
	return `${name}*=UTF-8''${encodeURIComponent(value).replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export function boundary(): string {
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

export function ownAutocrypt(address: string): string | null {
	const email = address.trim().toLowerCase();

	for (const item of keyring.own) {
		if (!item.summary.emails.includes(email)) continue;
		const minimal = autocryptKey(item.key, email);
		const value = minimal ? autocryptHeader(email, minimal.keydata) : null;
		if (value) return value;
	}

	return null;
}

async function learnSigner(sender: string): Promise<boolean> {
	if (!sender || !store || keyring.contacts.some((item) => item.email === sender)) return false;
	const before = keyring.contacts.length;
	await findRecipientKeys([sender]);
	return keyring.contacts.length > before;
}

export function latin1(bytes: Uint8Array): string {
	let text = "";
	for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return text;
}

export function fromLatin1(text: string): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(text.length);
	for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index) & 0xff;
	return bytes;
}

export function headerBlock(text: string): { headers: string; body: number } {
	const match = /\r?\n\r?\n/u.exec(text);
	return match ? { headers: text.slice(0, match.index), body: match.index + match[0].length } : { headers: text, body: text.length };
}

export function contentType(headers: string): string {
	const unfolded = headers.replace(/\r?\n[ \t]+/gu, " ");
	return /^content-type:\s*(.*)$/imu.exec(unfolded)?.[1] ?? "";
}

export function typeParameter(type: string, name: string): string | undefined {
	const match = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "iu").exec(type);
	return match?.[1] ?? match?.[2];
}

export function multipartParts(text: string, start: number, marker: string): Array<{ start: number; end: number }> {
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

export function partBody(text: string, part: { start: number; end: number }): string {
	const slice = text.slice(part.start, part.end);
	const { headers, body } = headerBlock(slice);
	const value = slice.slice(body);
	return /content-transfer-encoding:\s*base64/iu.test(headers) ? atob(value.replace(/\s+/gu, "")) : value;
}

export function canonical(text: string): Uint8Array<ArrayBuffer> {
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

export function looksLikeMime(data: Uint8Array): boolean {
	const head = latin1(data.subarray(0, Math.min(data.length, 4096)));
	return /^(?:[\w-]+:[^\n]*\r?\n(?:[ \t][^\n]*\r?\n)*)*content-type:/iu.test(head);
}

async function decryptPayload(payload: Uint8Array | string, sender: string): Promise<ProtectedContent> {
	if (keyring.protection === "locked") {
		return {
			state: { kind: "locked", signature: { status: "none", signer: "" }, reason: t("Unlock your OpenPGP keys to read this message"), needsUnlock: true },
		};
	}

	if (keyring.own.length === 0) {
		return {
			state:
				missingKeys().length > 0
					? {
							kind: "locked",
							signature: { status: "none", signer: "" },
							reason: t("Import your private key on this device to read this message"),
							needsKey: true,
						}
					: { kind: "locked", signature: { status: "none", signer: "" }, reason: t("Add your OpenPGP key under Settings to read this message") },
		};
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
		const reason = error instanceof Error ? error.message : t("The message could not be decrypted");
		return {
			state: {
				kind: "locked",
				signature: { status: "none", signer: "" },
				reason,
				...(/not encrypted to any of your keys/u.test(reason) && missingKeys().length > 0 && { needsKey: true }),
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

export function attachmentBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
	return typeof content === "string" ? encoder.encode(content) : content instanceof Uint8Array ? content : new Uint8Array(content);
}

export async function openProtected(source: ProtectedSource): Promise<ProtectedContent | null> {
	const sender = source.sender.toLowerCase();

	if (/multipart\/encrypted/iu.test(source.contentType) || source.attachments.some((item) => item.mimeType === "application/pgp-encrypted")) {
		const candidates = source.attachments.filter((item) => item.mimeType !== "application/pgp-encrypted");
		const armored = candidates.map((item) => latin1(attachmentBytes(item.content))).find((text) => text.includes("-----BEGIN PGP MESSAGE-----"));
		const payload = armored ? armoredBlock(armored, "MESSAGE") : candidates[0] ? attachmentBytes(candidates[0].content) : undefined;

		if (!payload) {
			return { state: { kind: "locked", signature: { status: "none", signer: "" }, reason: t("The encrypted part of this message is missing") } };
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
	const scheme = state.smime ? "S/MIME" : "OpenPGP";
	const signed =
		signature.status === "verified"
			? t("Signed by {signer}", { signer: signature.signer })
			: signature.status === "mismatch"
				? t("Signed by {signer}, which is not the sender address", { signer: signature.signer })
				: signature.status === "invalid"
					? t("The signature does not match the message")
					: signature.status === "unknown"
						? state.smime
							? `${signature.signer ? t("Signed with a certificate for {signer}.", { signer: signature.signer }) : t("Signed with a certificate.")} ${signature.note ?? t("The signature is not trusted")}`
							: t("Signed with a key you do not have")
						: "";

	if (state.kind === "locked")
		return { label: t("{scheme} encrypted", { scheme }), detail: state.reason ?? t("The message could not be decrypted"), tone: "warn" };
	const tone =
		signature.status === "verified"
			? "good"
			: signature.status === "invalid" || signature.status === "mismatch"
				? "bad"
				: state.smime && signature.status === "unknown"
					? "warn"
					: "plain";

	if (state.kind === "decrypted") {
		return {
			label: t("{scheme} encrypted", { scheme }),
			detail: signed ? t("Decrypted. {signed}", { signed }) : t("Decrypted. The message is not signed"),
			tone,
		};
	}

	return { label: t("{scheme} signed", { scheme }), detail: signed, tone };
}
