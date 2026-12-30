import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dearmor } from "@rabbitmail/openpgp";
import { composeMime } from "../src/mime-compose.ts";
import {
	canSignWithKey,
	clearKeyringPassphrase,
	createOwnKey,
	encryptDraft,
	forgetProtectedKeys,
	importContactKeys,
	importOwnKeys,
	keepKeysOnDevice,
	keyring,
	keyringUnlockKey,
	markKeyBackedUp,
	missingKeys,
	openProtected,
	privateKeyBackup,
	publicKeyText,
	removeOwnKey,
	resetKeyring,
	setKeyringPassphrase,
	signDraftOpenPgp,
	startStoredKeyring,
	storeKeysOnServer,
	unlockKeyring,
	unlockKeyringWithKey,
	type DeviceKeys,
	type KeyStore,
	type KeyStoreKind,
} from "../src/openpgp.ts";

function memoryStore(id: string, passphrase: boolean, saved = new Map<KeyStoreKind, string>()): KeyStore & { saved: Map<KeyStoreKind, string> } {
	return {
		id,
		passphrase,
		saved,
		read: async (kind) => (saved.has(kind) ? JSON.parse(saved.get(kind)!) : null),
		write: async (kind, value) => {
			saved.set(kind, JSON.stringify(value));
		},
	};
}

interface MemoryDevice extends DeviceKeys {
	saved: string | null;
}

function memoryDevice(): MemoryDevice {
	let sealedWith = "";
	const device: MemoryDevice = {
		saved: null,
		read: async (key) => (device.saved !== null && sealedWith === key.join(",") ? JSON.parse(device.saved) : null),
		write: async (key, value) => {
			sealedWith = key.join(",");
			device.saved = JSON.stringify(value);
		},
		clear: async () => {
			device.saved = null;
		},
	};
	return device;
}

function mailbox(saved: Map<KeyStoreKind, string>, device: DeviceKeys | undefined, passphrase = false): KeyStore & { writes: KeyStoreKind[] } {
	const writes: KeyStoreKind[] = [];
	const store = memoryStore("mailbox", passphrase, saved);
	return {
		...store,
		...(device && { device }),
		writes,
		write: async (kind, value) => {
			writes.push(kind);
			await store.write(kind, value);
		},
	};
}

function source(text: string) {
	return { raw: new Uint8Array(), contentType: "text/plain", text, attachments: [], sender: "ana@example.com" };
}

const draft = {
	from: { name: "Ana", address: "ana@example.com" },
	to: ["bor@example.net"],
	cc: [],
	bcc: [],
	subject: "Plans",
	text: "Meet at nine",
	html: "",
	attachments: [],
};

afterEach(() => resetKeyring());

describe("OpenPGP keys behind a passphrase", () => {
	test("a mailbox that needs a passphrase refuses a key until one is chosen, and stores nothing readable", async () => {
		const store = memoryStore("standard", true);
		await startStoredKeyring(store);
		expect(keyring.passphraseRequired).toBe(true);
		await expect(createOwnKey("", "ana@example.com", "curve25519")).rejects.toThrow("Choose a passphrase");
		await expect(setKeyringPassphrase("short")).rejects.toThrow("at least 10 characters");

		await setKeyringPassphrase("correct horse battery");
		await createOwnKey("", "ana@example.com", "curve25519");
		expect(keyring.protection).toBe("unlocked");
		const saved = store.saved.get("private")!;
		expect(JSON.parse(saved).version).toBe(2);
		expect(saved).not.toContain("PRIVATE KEY");
		expect(saved).not.toContain("ana@example.com");
	});

	test("the keys stay locked after a restart until the passphrase or the remembered key opens them", async () => {
		const store = memoryStore("standard", true);
		await startStoredKeyring(store);
		await setKeyringPassphrase("correct horse battery");
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		const remembered = keyringUnlockKey()!;
		expect(remembered).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		const message = await encryptDraft(draft, { selfOnly: true });
		resetKeyring();

		await startStoredKeyring(memoryStore("standard", true, store.saved));
		expect(keyring.protection).toBe("locked");
		expect(keyring.own).toHaveLength(0);
		expect(keyringUnlockKey()).toBeNull();
		await expect(createOwnKey("", "ana@example.com", "curve25519")).rejects.toThrow("Unlock your OpenPGP keys first");
		await expect(removeOwnKey(created.summary.fingerprint)).rejects.toThrow("Unlock your OpenPGP keys first");
		await expect(encryptDraft(draft, { selfOnly: true })).rejects.toThrow("Unlock your OpenPGP keys first");
		const source = { raw: new Uint8Array(), contentType: "text/plain", text: message, attachments: [], sender: "ana@example.com" };
		const locked = await openProtected(source);
		expect(locked?.state).toMatchObject({ kind: "locked", needsUnlock: true });

		await expect(unlockKeyring("wrong horse battery")).rejects.toThrow("The passphrase is not correct");
		expect(await unlockKeyringWithKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).toBe(false);
		expect(keyring.protection).toBe("locked");

		expect(await unlockKeyringWithKey(remembered)).toBe(true);
		expect(keyring.own.map((item) => item.summary.fingerprint)).toEqual([created.summary.fingerprint]);
		const opened = await openProtected(source);
		expect(opened?.state.kind).toBe("decrypted");
		expect(new TextDecoder().decode(opened!.mime!)).toContain("Subject: Plans");
		resetKeyring();

		await startStoredKeyring(memoryStore("standard", true, store.saved));
		await unlockKeyring("correct horse battery");
		expect(keyring.own).toHaveLength(1);
	});

	test("keys saved before the passphrase existed keep working and are sealed once a passphrase is chosen", async () => {
		const plain = memoryStore("zero-access", false);
		await startStoredKeyring(plain);
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		expect(plain.saved.get("private")).toContain("PRIVATE KEY");
		resetKeyring();

		const store = memoryStore("standard", true, plain.saved);
		await startStoredKeyring(store);
		expect(keyring.protection).toBe("none");
		expect(keyring.own).toHaveLength(1);
		await expect(createOwnKey("", "ana@example.com", "post-quantum")).rejects.toThrow("Choose a passphrase");
		expect(publicKeyText(created.summary.fingerprint)).toContain("PUBLIC KEY");

		await setKeyringPassphrase("correct horse battery");
		expect(store.saved.get("private")).not.toContain("PRIVATE KEY");
		await expect(clearKeyringPassphrase()).rejects.toThrow("behind a passphrase");
		resetKeyring();

		await startStoredKeyring(memoryStore("standard", true, store.saved));
		await unlockKeyring("correct horse battery");
		expect(keyring.own.map((item) => item.summary.fingerprint)).toEqual([created.summary.fingerprint]);
	});

	test("a new passphrase replaces the old one, and a mailbox that needs none can drop it", async () => {
		const store = memoryStore("zero-access", false);
		await startStoredKeyring(store);
		await createOwnKey("", "ana@example.com", "curve25519");
		await setKeyringPassphrase("first passphrase");
		const first = keyringUnlockKey()!;
		await setKeyringPassphrase("second passphrase");
		resetKeyring();

		await startStoredKeyring(memoryStore("zero-access", false, store.saved));
		expect(await unlockKeyringWithKey(first)).toBe(false);
		await expect(unlockKeyring("first passphrase")).rejects.toThrow("The passphrase is not correct");
		await unlockKeyring("second passphrase");
		await clearKeyringPassphrase();
		expect(keyring.protection).toBe("none");
		expect(JSON.parse(store.saved.get("private")!).version).toBe(1);
	});

	test("locked keys can be thrown away to start again", async () => {
		const store = memoryStore("standard", true);
		await startStoredKeyring(store);
		await setKeyringPassphrase("correct horse battery");
		await createOwnKey("", "ana@example.com", "curve25519");
		resetKeyring();

		await startStoredKeyring(memoryStore("standard", true, store.saved));
		await forgetProtectedKeys();
		expect(keyring.protection).toBe("none");
		expect(JSON.parse(store.saved.get("private")!)).toEqual({ version: 1, keys: [] });
		await setKeyringPassphrase("another passphrase");
		await createOwnKey("", "ana@example.com", "curve25519");
		expect(keyring.own).toHaveLength(1);
	});
});

describe("sealed keys in a form the app does not know", () => {
	test("are left alone instead of being replaced", async () => {
		const stored = JSON.stringify({ version: 3, sealed: { version: 9, something: "new" } });
		const store = memoryStore("standard", true, new Map([["private", stored]]));
		await expect(startStoredKeyring(store)).rejects.toThrow("cannot read");
		expect(keyring.loaded).toBe(false);
		await expect(setKeyringPassphrase("correct horse battery")).rejects.toThrow();
		await expect(forgetProtectedKeys()).rejects.toThrow();
		expect(store.saved.get("private")).toBe(stored);

		const open = memoryStore("zero-access", false, new Map([["private", stored]]));
		await expect(startStoredKeyring(open)).rejects.toThrow("cannot read");
		await expect(createOwnKey("", "ana@example.com", "curve25519")).rejects.toThrow("not loaded");
		expect(open.saved.get("private")).toBe(stored);
	});
});

describe("OpenPGP keys kept on the device", () => {
	test("a store with its own lookup finds a recipient key and remembers it", async () => {
		const other = memoryStore("other", false);
		await startStoredKeyring(other);
		const theirs = await createOwnKey("", "bor@example.net", "curve25519");
		const published = publicKeyText(theirs.summary.fingerprint);
		resetKeyring();

		const asked: string[] = [];
		const store: KeyStore = {
			...memoryStore("device", false),
			lookup: async (email) => {
				asked.push(email);
				return email === "bor@example.net" ? { key: published, source: "wkd" } : { key: null, source: null };
			},
		};
		await startStoredKeyring(store);
		await createOwnKey("", "ana@example.com", "curve25519");
		const message = await encryptDraft(draft);
		expect(message).toContain("BEGIN PGP MESSAGE");
		expect(asked).toEqual(["bor@example.net"]);
		expect(keyring.contacts.map((item) => [item.email, item.source])).toEqual([["bor@example.net", "wkd"]]);
		await expect(encryptDraft({ ...draft, to: ["nobody@example.org"] })).rejects.toThrow("No OpenPGP key was found for nobody@example.org");
	});

	test("a draft is encrypted to the writer alone, without asking for recipient keys", async () => {
		const asked: string[] = [];
		const store: KeyStore = {
			...memoryStore("device", false),
			lookup: async (email) => {
				asked.push(email);
				return { key: null, source: null };
			},
		};
		await startStoredKeyring(store);
		await createOwnKey("", "ana@example.com", "curve25519");
		const message = await encryptDraft(draft, { selfOnly: true });
		expect(asked).toEqual([]);
		const opened = await openProtected({ raw: new Uint8Array(), contentType: "text/plain", text: message, attachments: [], sender: "ana@example.com" });
		expect(opened?.state.kind).toBe("decrypted");
		expect(opened?.state.signature.status).toBe("verified");
		expect(new TextDecoder().decode(opened!.mime!)).toContain("Subject: Plans");
	});

	test("a post quantum key works without a RabbitMail mailbox, from the key lookup to the reply", async () => {
		const other = memoryStore("other", false);
		await startStoredKeyring(other);
		const theirs = await createOwnKey("", "bor@example.net", "post-quantum");
		const published = publicKeyText(theirs.summary.fingerprint);
		expect(dearmor(published).data.length).toBeLessThan(64 * 1024);
		resetKeyring();

		const store: KeyStore = {
			...memoryStore("device", false),
			lookup: async (email) => (email === "bor@example.net" ? { key: published, source: "wkd" } : { key: null, source: null }),
		};
		await startStoredKeyring(store);
		const mine = await createOwnKey("", "ana@example.com", "post-quantum");
		expect(mine.summary.postQuantum).toBe(true);
		const message = await encryptDraft(draft);
		const sender = publicKeyText(mine.summary.fingerprint);
		resetKeyring();

		await startStoredKeyring(other);
		await importContactKeys(sender);
		const opened = await openProtected({ ...source(message), sender: "ana@example.com" });
		expect(opened?.state).toMatchObject({ kind: "decrypted", signature: { status: "verified" }, decryptionKey: { postQuantum: true } });
		expect(new TextDecoder().decode(opened!.mime!)).toContain("Subject: Plans");
	});

	test("a contact key can be added by hand", async () => {
		const other = memoryStore("other", false);
		await startStoredKeyring(other);
		const theirs = await createOwnKey("", "bor@example.net", "curve25519");
		const published = publicKeyText(theirs.summary.fingerprint);
		resetKeyring();

		const store = memoryStore("device", false);
		await startStoredKeyring(store);
		await importContactKeys(published);
		expect(JSON.parse(store.saved.get("contacts")!).keys).toHaveLength(1);
	});
});

describe("private keys kept only on the devices of their owner", () => {
	test("moving the keys to the device leaves public keys alone on the server", async () => {
		const saved = new Map<KeyStoreKind, string>();
		const laptop = memoryDevice();
		await startStoredKeyring(mailbox(saved, laptop));
		expect(keyring.deviceCapable).toBe(true);
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		expect(saved.get("private")).toContain("PRIVATE KEY");

		await keepKeysOnDevice();
		expect(keyring.deviceOnly).toBe(true);
		const stored = JSON.parse(saved.get("private")!);
		expect(stored).toMatchObject({ version: 3, device: true });
		expect(stored.storageKey).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		expect(saved.get("private")).not.toContain("PRIVATE KEY");
		expect(saved.get("private")).toContain("PUBLIC KEY");
		expect(laptop.saved).toContain("PRIVATE KEY");
		expect(missingKeys()).toEqual([]);
		const message = await encryptDraft(draft, { selfOnly: true });
		resetKeyring();

		await startStoredKeyring(mailbox(saved, laptop));
		expect(keyring.deviceOnly).toBe(true);
		expect(keyring.own.map((item) => item.summary.fingerprint)).toEqual([created.summary.fingerprint]);
		expect(missingKeys()).toEqual([]);
		expect((await openProtected(source(message)))?.state.kind).toBe("decrypted");
	});

	test("another device asks for the private key and takes the right one from a backup", async () => {
		const saved = new Map<KeyStoreKind, string>();
		await startStoredKeyring(mailbox(saved, memoryDevice()));
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		await keepKeysOnDevice();
		const message = await encryptDraft(draft, { selfOnly: true });
		const backup = await privateKeyBackup("backup passphrase");
		expect(backup).toContain("PRIVATE KEY");
		resetKeyring();

		const phone = memoryDevice();
		const store = mailbox(saved, phone);
		await startStoredKeyring(store);
		expect(keyring.own).toHaveLength(0);
		expect(missingKeys().map((item) => item.summary.fingerprint)).toEqual([created.summary.fingerprint]);
		expect(publicKeyText(created.summary.fingerprint)).toContain("PUBLIC KEY");
		await expect(encryptDraft(draft, { selfOnly: true })).rejects.toThrow("Import your private key on this device");
		expect((await openProtected(source(message)))?.state).toMatchObject({ kind: "locked", needsKey: true });

		await expect(importOwnKeys(backup, "wrong passphrase")).rejects.toThrow("The passphrase is not correct");
		expect(phone.saved).toBeNull();
		await importOwnKeys(backup, "backup passphrase");
		expect(missingKeys()).toEqual([]);
		expect(keyring.unbacked).toEqual([]);
		expect(store.writes).toEqual([]);
		expect(phone.saved).toContain("PRIVATE KEY");
		expect((await openProtected(source(message)))?.state.kind).toBe("decrypted");
	});

	test("a key made on one device is listed for the others and counts as not backed up until it is exported", async () => {
		const saved = new Map<KeyStoreKind, string>();
		const laptop = memoryDevice();
		await startStoredKeyring(mailbox(saved, laptop));
		await keepKeysOnDevice();
		expect(JSON.parse(saved.get("private")!).keys).toEqual([]);
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		expect(keyring.unbacked).toEqual([created.summary.fingerprint]);
		expect(JSON.parse(saved.get("private")!).keys).toHaveLength(1);
		expect(saved.get("private")).not.toContain("PRIVATE KEY");
		resetKeyring();

		await startStoredKeyring(mailbox(saved, laptop));
		expect(keyring.unbacked).toEqual([created.summary.fingerprint]);
		await markKeyBackedUp(created.summary.fingerprint);
		resetKeyring();

		await startStoredKeyring(mailbox(saved, laptop));
		expect(keyring.unbacked).toEqual([]);
		resetKeyring();

		await startStoredKeyring(mailbox(saved, memoryDevice()));
		expect(missingKeys().map((item) => item.summary.fingerprint)).toEqual([created.summary.fingerprint]);
	});

	test("a backup of several keys brings all of them to a new device", async () => {
		const saved = new Map<KeyStoreKind, string>();
		await startStoredKeyring(mailbox(saved, memoryDevice()));
		await createOwnKey("", "ana@example.com", "curve25519");
		await createOwnKey("", "ana@example.org", "curve25519");
		await keepKeysOnDevice();
		const backup = await privateKeyBackup("backup passphrase");
		resetKeyring();

		await startStoredKeyring(mailbox(saved, memoryDevice()));
		expect(missingKeys()).toHaveLength(2);
		await importOwnKeys(backup, "backup passphrase");
		expect(keyring.own).toHaveLength(2);
		expect(missingKeys()).toEqual([]);
	});

	test("a standard mailbox needs no passphrase for keys on the device, and one can still lock them", async () => {
		const saved = new Map<KeyStoreKind, string>();
		const laptop = memoryDevice();
		await startStoredKeyring(mailbox(saved, laptop, true));
		expect(keyring.passphraseRequired).toBe(true);
		await keepKeysOnDevice();
		expect(keyring.passphraseRequired).toBe(false);
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		expect(laptop.saved).toContain("PRIVATE KEY");

		await setKeyringPassphrase("correct horse battery");
		expect(laptop.saved).not.toContain("PRIVATE KEY");
		expect(saved.get("private")).not.toContain("sealed");
		resetKeyring();

		await startStoredKeyring(mailbox(saved, laptop, true));
		expect(keyring.protection).toBe("locked");
		expect(missingKeys()).toEqual([]);
		await expect(removeOwnKey(created.summary.fingerprint)).rejects.toThrow("Unlock your OpenPGP keys first");
		await unlockKeyring("correct horse battery");
		expect(keyring.own).toHaveLength(1);
		await clearKeyringPassphrase();
		expect(laptop.saved).toContain("PRIVATE KEY");
		resetKeyring();

		await startStoredKeyring(mailbox(saved, laptop, true));
		await setKeyringPassphrase("correct horse battery");
		resetKeyring();
		await startStoredKeyring(mailbox(saved, laptop, true));
		await forgetProtectedKeys();
		expect(laptop.saved).toBeNull();
		expect(missingKeys().map((item) => item.summary.fingerprint)).toEqual([created.summary.fingerprint]);
		expect(JSON.parse(saved.get("private")!).keys).toHaveLength(1);
	});

	test("removing a key takes it off the list, also from a device that never had the private key", async () => {
		const saved = new Map<KeyStoreKind, string>();
		const laptop = memoryDevice();
		await startStoredKeyring(mailbox(saved, laptop));
		await keepKeysOnDevice();
		const first = await createOwnKey("", "ana@example.com", "curve25519");
		const second = await createOwnKey("", "ana@example.org", "curve25519");
		await removeOwnKey(first.summary.fingerprint);
		expect(JSON.parse(saved.get("private")!).keys).toHaveLength(1);
		expect(laptop.saved).not.toBeNull();
		expect(JSON.parse(laptop.saved!).fingerprints).toEqual([second.summary.fingerprint]);
		resetKeyring();

		await startStoredKeyring(mailbox(saved, memoryDevice()));
		expect(missingKeys()).toHaveLength(1);
		await removeOwnKey(second.summary.fingerprint);
		expect(missingKeys()).toEqual([]);
		expect(JSON.parse(saved.get("private")!)).toMatchObject({ version: 3, device: true, keys: [] });
	});

	test("the keys go back to the server only when every private key is here and the mailbox rule on passphrases is met", async () => {
		const saved = new Map<KeyStoreKind, string>();
		const laptop = memoryDevice();
		await startStoredKeyring(mailbox(saved, laptop, true));
		await keepKeysOnDevice();
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		const backup = await privateKeyBackup("backup passphrase");
		resetKeyring();

		const phone = memoryDevice();
		await startStoredKeyring(mailbox(saved, phone, true));
		await expect(storeKeysOnServer()).rejects.toThrow("Import the private key of every key");
		await importOwnKeys(backup, "backup passphrase");
		await expect(storeKeysOnServer()).rejects.toThrow("Choose a passphrase");
		expect(keyring.deviceOnly).toBe(true);
		expect(saved.get("private")).not.toContain("PRIVATE KEY");

		await setKeyringPassphrase("correct horse battery");
		await storeKeysOnServer();
		expect(keyring.deviceOnly).toBe(false);
		expect(keyring.passphraseRequired).toBe(true);
		expect(phone.saved).toBeNull();
		expect(JSON.parse(saved.get("private")!).version).toBe(2);
		expect(saved.get("private")).not.toContain("PRIVATE KEY");
		resetKeyring();

		await startStoredKeyring(mailbox(saved, laptop, true));
		expect(keyring.deviceOnly).toBe(false);
		await unlockKeyring("correct horse battery");
		expect(keyring.own.map((item) => item.summary.fingerprint)).toEqual([created.summary.fingerprint]);
	});

	test("a change from another device is loaded again instead of being overwritten", async () => {
		const saved = new Map<KeyStoreKind, string>();
		const laptop = memoryDevice();
		await startStoredKeyring(mailbox(saved, laptop));
		await createOwnKey("", "ana@example.com", "curve25519");
		const elsewhere = JSON.stringify({ version: 3, device: true, storageKey: "A".repeat(43), keys: [] });
		saved.set("private", elsewhere);

		await expect(createOwnKey("", "ana@example.org", "curve25519")).rejects.toThrow("changed on another device");
		expect(saved.get("private")).toBe(elsewhere);
		expect(keyring.loaded).toBe(false);
		await startStoredKeyring(mailbox(saved, laptop));
		expect(keyring.deviceOnly).toBe(true);
		expect(keyring.own).toEqual([]);
	});

	test("keys that two devices add at the same time are both kept on the list", async () => {
		const saved = new Map<KeyStoreKind, string>();
		await startStoredKeyring(mailbox(saved, memoryDevice()));
		await keepKeysOnDevice();
		const first = await createOwnKey("", "ana@example.com", "curve25519");
		const withFirst = saved.get("private")!;
		await removeOwnKey(first.summary.fingerprint);
		const second = await createOwnKey("", "ana@example.org", "curve25519");
		const stale = JSON.parse(saved.get("private")!);
		saved.set("private", JSON.stringify({ ...stale, keys: [...stale.keys, ...JSON.parse(withFirst).keys] }));

		const third = await createOwnKey("", "ana@example.net", "curve25519");
		expect(JSON.parse(saved.get("private")!).keys).toHaveLength(3);
		expect(missingKeys().map((item) => item.summary.fingerprint)).toEqual([first.summary.fingerprint]);
		expect(keyring.own.map((item) => item.summary.fingerprint)).toEqual([second.summary.fingerprint, third.summary.fingerprint]);
	});

	test("a device without key storage shows the keys and refuses to hold one", async () => {
		const saved = new Map<KeyStoreKind, string>();
		await startStoredKeyring(mailbox(saved, memoryDevice()));
		await createOwnKey("", "ana@example.com", "curve25519");
		await keepKeysOnDevice();
		const backup = await privateKeyBackup("backup passphrase");
		resetKeyring();

		await startStoredKeyring(mailbox(saved, undefined));
		expect(keyring.deviceCapable).toBe(false);
		expect(missingKeys()).toHaveLength(1);
		await expect(importOwnKeys(backup, "backup passphrase")).rejects.toThrow("storage is not available");
		resetKeyring();

		const plain = new Map<KeyStoreKind, string>();
		await startStoredKeyring(mailbox(plain, undefined));
		await expect(keepKeysOnDevice()).rejects.toThrow("storage is not available");
	});
});

describe("mail signed with OpenPGP and not encrypted", () => {
	const letter = {
		...draft,
		subject: "Pl\u00e4ne",
		html: "<p>Meet at nine</p>",
		attachments: [{ name: "pl\u00e4ne.txt", type: "text/plain", content: new TextEncoder().encode("Nine o'clock\n") }],
	};
	const outer = { from: draft.from, to: ["bor@example.net"], subject: "Plans", text: "" };
	const received = (raw: Uint8Array, sender = "ana@example.com") => ({ raw, contentType: "multipart/signed", text: "", attachments: [], sender });

	test("the signature covers the whole message, and the reader and GnuPG both accept it", async () => {
		await startStoredKeyring(memoryStore("plain", false));
		expect(canSignWithKey("ana@example.com")).toBe(false);
		await expect(signDraftOpenPgp(letter)).rejects.toThrow("You have no OpenPGP key for ana@example.com that can sign");
		const created = await createOwnKey("", "ana@example.com", "curve25519");
		expect(canSignWithKey("Ana@Example.com")).toBe(true);
		expect(canSignWithKey("other@example.com")).toBe(false);

		const signed = await signDraftOpenPgp(letter);
		expect(signed.micalg).toBe("pgp-sha512");
		expect(signed.content).toMatch(/^[\t\r\n\x20-\x7e]*$/u);
		expect(signed.content.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/u);
		expect(signed.content).toStartWith("Content-Type: multipart/mixed");
		expect(signed.content).toContain("To: bor@example.net\r\n");
		expect(signed.signature).toStartWith("-----BEGIN PGP SIGNATURE-----");

		const { raw } = composeMime({ ...outer, openpgpSigned: signed });
		const text = new TextDecoder().decode(raw);
		expect(text).toContain('Content-Type: multipart/signed; protocol="application/pgp-signature"; micalg=pgp-sha512;');
		expect(text).toContain("Subject: Plans");
		expect(text).toContain(`\r\n${signed.content}\r\n--`);
		expect(text).not.toContain("-----BEGIN PGP MESSAGE-----");

		expect((await openProtected(received(raw)))?.state).toMatchObject({ kind: "signed", signature: { status: "verified", signer: "ana@example.com" } });
		expect((await openProtected(received(raw, "eve@example.com")))?.state.signature.status).toBe("mismatch");
		const changed = new TextEncoder().encode(text.replace("TWVldCBhdCBuaW5l", "TWVldCBhdCB0ZW4="));
		expect(changed).not.toEqual(raw);
		expect((await openProtected(received(changed)))?.state.signature.status).toBe("invalid");

		if (Bun.which("gpg")) {
			const home = mkdtempSync(join(tmpdir(), "rabbitmail-gpg-"));
			const gpg = (args: string[]) => Bun.spawnSync(["gpg", "--homedir", home, "--batch", "--no-tty", ...args], { stdout: "pipe", stderr: "pipe" });

			try {
				writeFileSync(join(home, "key.asc"), publicKeyText(created.summary.fingerprint));
				writeFileSync(join(home, "part.eml"), signed.content);
				writeFileSync(join(home, "signature.asc"), signed.signature);
				writeFileSync(join(home, "other.eml"), signed.content.replace("TWVldCBhdCBuaW5l", "TWVldCBhdCB0ZW4="));
				expect(gpg(["--import", join(home, "key.asc")]).exitCode).toBe(0);
				const verified = gpg(["--verify", join(home, "signature.asc"), join(home, "part.eml")]);
				expect(verified.stderr.toString()).toContain("Good signature");
				expect(verified.exitCode).toBe(0);
				expect(gpg(["--verify", join(home, "signature.asc"), join(home, "other.eml")]).exitCode).not.toBe(0);
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		}
	});

	test("keys sealed with a passphrase sign once they are unlocked", async () => {
		const store = memoryStore("standard", true);
		await startStoredKeyring(store);
		await setKeyringPassphrase("correct horse battery");
		await createOwnKey("", "ana@example.com", "curve25519");
		resetKeyring();

		await startStoredKeyring(memoryStore("standard", true, store.saved));
		expect(keyring.protection).toBe("locked");
		expect(canSignWithKey("ana@example.com")).toBe(false);
		await expect(signDraftOpenPgp(letter)).rejects.toThrow("Unlock your OpenPGP keys first");
		await unlockKeyring("correct horse battery");
		expect(canSignWithKey("ana@example.com")).toBe(true);
		const { raw } = composeMime({ ...outer, openpgpSigned: await signDraftOpenPgp(letter) });
		expect((await openProtected(received(raw)))?.state.signature.status).toBe("verified");
	});

	test("a device that does not hold the private key cannot sign", async () => {
		const saved = new Map<KeyStoreKind, string>();
		await startStoredKeyring(mailbox(saved, memoryDevice()));
		await createOwnKey("", "ana@example.com", "curve25519");
		await keepKeysOnDevice();
		expect(canSignWithKey("ana@example.com")).toBe(true);
		resetKeyring();

		await startStoredKeyring(mailbox(saved, memoryDevice()));
		expect(missingKeys()).toHaveLength(1);
		expect(canSignWithKey("ana@example.com")).toBe(false);
		await expect(signDraftOpenPgp(letter)).rejects.toThrow("You have no OpenPGP key for ana@example.com that can sign");
	});

	test("a Curve25519 key signs when there is one, so that more apps can check the signature", async () => {
		await startStoredKeyring(memoryStore("plain", false));
		await createOwnKey("", "ana@example.com", "post-quantum");
		const modern = composeMime({ ...outer, openpgpSigned: await signDraftOpenPgp(letter) });
		expect((await openProtected(received(modern.raw)))?.state.signature).toMatchObject({ status: "verified", evidence: [{ signatureVersion: 6 }] });

		await createOwnKey("", "ana@example.com", "curve25519");
		const classic = composeMime({ ...outer, openpgpSigned: await signDraftOpenPgp(letter) });
		expect((await openProtected(received(classic.raw)))?.state.signature).toMatchObject({ status: "verified", evidence: [{ signatureVersion: 4 }] });
	});
});
