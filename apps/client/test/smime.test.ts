import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCertificates, type Certificate } from "@rabbitmail/smime";
import { composeMime } from "../src/mime-compose.ts";
import {
	forgetProtectedKeys,
	keepKeysOnDevice,
	keyring,
	resetKeyring,
	setKeyringPassphrase,
	startStoredKeyring,
	unlockKeyring,
	type DeviceKeys,
	type KeyStore,
	type KeyStoreKind,
} from "../src/openpgp.ts";
import {
	contactCertificateText,
	encryptDraftSmime,
	exportOwnCertificate,
	importContactCertificates,
	importOwnCertificate,
	openSmime,
	refreshSmime,
	removeContactCertificate,
	removeOwnCertificate,
	resetSmime,
	setCertificateTrusted,
	signDraft,
	smime,
	smimeCandidate,
	smimeReadiness,
	useTrustAnchors,
} from "../src/smime.ts";

const hasOpenssl = Bun.which("openssl") !== null;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function memoryStore(
	id: string,
	passphrase: boolean,
	saved = new Map<KeyStoreKind, string>(),
	device?: DeviceKeys,
): KeyStore & { saved: Map<KeyStoreKind, string> } {
	return {
		id,
		passphrase,
		saved,
		...(device && { device }),
		read: async (kind) => (saved.has(kind) ? JSON.parse(saved.get(kind)!) : null),
		write: async (kind, value) => {
			saved.set(kind, JSON.stringify(value));
		},
	};
}

function memoryDevice(): DeviceKeys & { saved: string | null } {
	const device = {
		saved: null as string | null,
		read: async () => (device.saved === null ? null : JSON.parse(device.saved)),
		write: async (_key: Uint8Array, value: unknown) => {
			device.saved = JSON.stringify(value);
		},
		clear: async () => {
			device.saved = null;
		},
	};
	return device;
}

const draft = {
	from: { name: "Ana", address: "ana@example.org" },
	to: ["ben@example.org"],
	cc: [],
	bcc: [],
	subject: "Načrt za torek",
	text: "Dobimo se ob devetih.\n.\nFrom here on, nothing changes.  \n",
	html: "<p>Dobimo se ob <b>devetih</b>.</p>",
	attachments: [{ name: "načrt.txt", type: "text/plain", content: encoder.encode("line one\nline two\n") }],
};

describe.if(hasOpenssl)("S/MIME in the client", () => {
	let home = "";
	let root: Certificate;
	const path = (name: string) => join(home, name);
	const openssl = (args: string[], input?: Uint8Array) => {
		const result = Bun.spawnSync(["openssl", ...args], { cwd: home, stdin: input ?? "ignore" });
		return { ok: result.exitCode === 0, out: new Uint8Array(result.stdout), err: result.stderr.toString() };
	};
	const must = (args: string[], input?: Uint8Array) => {
		const result = openssl(args, input);
		if (!result.ok) throw new Error(`openssl ${args.join(" ")}\n${result.err}`);
		return result.out;
	};
	const file = (name: string) => new Uint8Array(readFileSync(path(name)));
	const mail = (address: string, body: Awaited<ReturnType<typeof signDraft>>) =>
		composeMime({ from: { name: "", address }, to: ["ben@example.org"], subject: draft.subject, text: "", smime: body }).raw;
	const source = (raw: Uint8Array, sender: string) => ({ raw, sender });
	const start = async (id = "mailbox") => {
		const store = memoryStore(id, false);
		await startStoredKeyring(store);
		return store;
	};

	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), "rabbitmail-client-smime-"));
		const user = (name: string, usage: string) => [
			`[${name}]`,
			"basicConstraints=CA:FALSE",
			`keyUsage=critical,${usage}`,
			"extendedKeyUsage=emailProtection",
			"subjectKeyIdentifier=hash",
			`subjectAltName=email:${name}@example.org`,
		];
		writeFileSync(
			path("extensions.cnf"),
			[
				...user("ana", "digitalSignature,keyEncipherment"),
				...user("ben", "digitalSignature,keyAgreement"),
				...user("signer", "digitalSignature"),
				...user("cara", "digitalSignature,keyEncipherment"),
			].join("\n"),
		);
		must([
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			"root.key",
			"-out",
			"root.pem",
			"-subj",
			"/CN=Test Root/O=RabbitMail Test",
			"-days",
			"3650",
		]);
		const issue = (name: string, key: string[], ca = true) => {
			must(["genpkey", ...key, "-out", `${name}.key`]);
			must(["req", "-new", "-key", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name} user/O=RabbitMail Test`]);
			must([
				"x509",
				"-req",
				"-in",
				`${name}.csr`,
				...(ca ? ["-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial"] : ["-signkey", `${name}.key`]),
				"-out",
				`${name}.pem`,
				"-days",
				"365",
				"-extfile",
				"extensions.cnf",
				"-extensions",
				name,
			]);
			must([
				"pkcs12",
				"-export",
				"-inkey",
				`${name}.key`,
				"-in",
				`${name}.pem`,
				...(ca ? ["-certfile", "root.pem"] : []),
				"-out",
				`${name}.p12`,
				"-passout",
				"pass:import me",
			]);
		};
		issue("ana", ["-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"]);
		issue("ben", ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"]);
		issue("signer", ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-384"]);
		issue("cara", ["-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"], false);
	});

	afterAll(() => {
		rmSync(home, { recursive: true, force: true });
	});

	afterEach(() => {
		setSystemTime();
		resetKeyring();
		resetSmime();
		useTrustAnchors(undefined);
	});

	const trustRoot = async () => {
		root = (await readCertificates(file("root.pem")))[0]!;
		useTrustAnchors([root]);
	};

	const benSigned = (text = "Content-Type: text/plain\r\n\r\nHello from Ben\r\n") =>
		must(
			[
				"cms",
				"-sign",
				"-signer",
				"ben.pem",
				"-inkey",
				"ben.key",
				"-certfile",
				"root.pem",
				"-from",
				"ben@example.org",
				"-to",
				"ana@example.org",
				"-subject",
				"Hi",
			],
			encoder.encode(text),
		);

	test("a certificate file is imported, listed and stored with the keys", async () => {
		await trustRoot();
		const store = await start();
		await expect(importOwnCertificate(file("ana.p12"), "wrong")).rejects.toThrow("The password is not correct");
		expect(await importOwnCertificate(file("ana.p12"), "import me")).toEqual(["ana@example.org"]);
		expect(smime.own).toHaveLength(1);
		expect(smime.own[0]).toMatchObject({
			emails: ["ana@example.org"],
			status: "Valid",
			usable: true,
			canSign: true,
			canEncrypt: true,
			issuerTrusted: true,
			issuer: "Test Root",
		});
		expect(JSON.parse(store.saved.get("private")!).smime).toHaveLength(1);

		await importOwnCertificate(file("ana.p12"), "import me");
		expect(smime.own).toHaveLength(1);

		resetKeyring();
		resetSmime();
		await startStoredKeyring(memoryStore("mailbox", false, store.saved));
		await refreshSmime();
		expect(smime.own.map((item) => item.emails[0])).toEqual(["ana@example.org"]);

		const exported = await exportOwnCertificate(smime.own[0]!.fingerprint, "a new password");
		writeFileSync(path("exported.p12"), exported);
		expect(decoder.decode(must(["pkcs12", "-in", "exported.p12", "-passin", "pass:a new password", "-nokeys"]))).toContain("BEGIN CERTIFICATE");
		await expect(exportOwnCertificate(smime.own[0]!.fingerprint, "short")).rejects.toThrow("at least 8 characters");

		await removeOwnCertificate(smime.own[0]!.fingerprint);
		expect(smime.own).toHaveLength(0);
		expect(JSON.parse(store.saved.get("private")!).smime).toBeUndefined();
	});

	test("a mailbox that needs a passphrase seals the certificate key with it", async () => {
		await trustRoot();
		const store = memoryStore("standard", true);
		await startStoredKeyring(store);
		await expect(importOwnCertificate(file("ana.p12"), "import me")).rejects.toThrow("Choose a passphrase");
		await setKeyringPassphrase("correct horse battery");
		await importOwnCertificate(file("ana.p12"), "import me");
		const saved = store.saved.get("private")!;
		expect(JSON.parse(saved).version).toBe(2);
		expect(saved).not.toContain(keyring.smime[0]!.key.slice(0, 40));

		const sealed = await encryptDraftSmime(draft, { selfOnly: true });
		resetKeyring();
		resetSmime();
		await startStoredKeyring(memoryStore("standard", true, store.saved));
		expect(keyring.protection).toBe("locked");
		const locked = await openSmime(source(mail("ana@example.org", sealed), "ana@example.org"));
		expect(locked?.state).toMatchObject({ kind: "locked", needsUnlock: true });
		await expect(signDraft(draft)).rejects.toThrow("Unlock your keys first");

		await unlockKeyring("correct horse battery");
		const opened = await openSmime(source(mail("ana@example.org", sealed), "ana@example.org"));
		expect(opened?.state.kind).toBe("decrypted");
		expect(decoder.decode(opened!.mime!)).toContain("protected-headers");

		await forgetProtectedKeys();
		expect(keyring.smime).toEqual([]);
	});

	test("certificate keys kept only on the device never reach the server", async () => {
		await trustRoot();
		const device = memoryDevice();
		const store = memoryStore("standard", true, new Map(), device);
		await startStoredKeyring(store);
		await keepKeysOnDevice();
		await importOwnCertificate(file("ana.p12"), "import me");
		expect(store.saved.get("private")).not.toContain("smime");
		expect(device.saved).toContain(keyring.smime[0]!.key.slice(0, 40));

		const sealed = await encryptDraftSmime(draft, { selfOnly: true });
		resetKeyring();
		resetSmime();
		await startStoredKeyring(memoryStore("standard", true, store.saved, memoryDevice()));
		const elsewhere = await openSmime(source(mail("ana@example.org", sealed), "ana@example.org"));
		expect(elsewhere?.state).toMatchObject({ kind: "locked", needsKey: true });
	});

	test("a signed message verifies in OpenSSL and here, and a changed one does not", async () => {
		await trustRoot();
		await start();
		await importOwnCertificate(file("ana.p12"), "import me");
		const body = await signDraft(draft);
		expect(body).toMatchObject({ type: "signed", micalg: "sha-256" });
		expect(/^[\t\r\n\x20-\x7e]*$/u.test(body.content!)).toBe(true);
		const raw = mail("ana@example.org", body);
		writeFileSync(path("signed.eml"), raw);
		const verified = openssl(["cms", "-verify", "-in", "signed.eml", "-CAfile", "root.pem", "-purpose", "smimesign"]);
		expect(verified.err).toContain("successful");
		expect(decoder.decode(verified.out)).toBe(body.content!);

		expect(smimeCandidate('multipart/signed; protocol="application/pkcs7-signature"')).toBe(true);
		expect(smimeCandidate('multipart/signed; protocol="application/pgp-signature"')).toBe(false);
		const opened = await openSmime(source(raw, "ana@example.org"));
		expect(opened?.state).toMatchObject({ kind: "signed", signature: { status: "verified", signer: "ana@example.org" } });
		expect(opened?.state.smime?.signers[0]).toMatchObject({ status: "verified", trust: "authority", chain: ["Test Root"] });
		expect(decoder.decode(opened!.mime!)).toBe(body.content!);

		const other = await openSmime(source(raw, "someone@example.org"));
		expect(other?.state.signature.status).toBe("mismatch");

		const changed = decoder.decode(raw).replace(body.content!.slice(-40), body.content!.slice(-40).replace(/[A-Za-z]/u, "x"));
		const tampered = await openSmime(source(encoder.encode(changed), "ana@example.org"));
		expect(tampered?.state.signature.status).toBe("invalid");
	});

	test("a signature from an unknown issuer is not trusted until you trust the certificate", async () => {
		await start();
		useTrustAnchors([]);
		const raw = benSigned();
		const opened = await openSmime(source(raw, "ben@example.org"));
		expect(opened?.state.signature).toMatchObject({ status: "unknown", signer: "ben@example.org" });
		const signer = opened!.state.smime!.signers[0]!;
		expect(signer).toMatchObject({ status: "untrusted", trust: "none" });
		expect(signer.reason).not.toBe("");
		expect(keyring.certificates).toEqual([]);

		await setCertificateTrusted(signer.certificate!.fingerprint, true);
		expect(smime.contacts).toHaveLength(1);
		expect(smime.contacts[0]).toMatchObject({ email: "ben@example.org", status: "Trusted by you", usable: true, pinned: true });
		const again = await openSmime(source(raw, "ben@example.org"));
		expect(again?.state.signature.status).toBe("verified");
		expect(again?.state.smime?.signers[0]).toMatchObject({ trust: "you" });

		await setCertificateTrusted(signer.certificate!.fingerprint, false);
		expect((await openSmime(source(raw, "ben@example.org")))?.state.signature.status).toBe("unknown");
		expect(smime.contacts[0]).toMatchObject({ status: "Issuer not trusted", usable: false });
	});

	test("a SHA-1 signature is never shown as verified", async () => {
		await trustRoot();
		await start();
		const made = Bun.spawnSync(
			[
				"openssl",
				"cms",
				"-sign",
				"-md",
				"sha1",
				"-signer",
				"ben.pem",
				"-inkey",
				"ben.key",
				"-from",
				"ben@example.org",
				"-to",
				"ana@example.org",
				"-subject",
				"Old",
			],
			{
				cwd: home,
				stdin: encoder.encode("Content-Type: text/plain\r\n\r\nSigned the old way\r\n"),
				env: { ...process.env, OPENSSL_ENABLE_SHA1_SIGNATURES: "1" },
			},
		);

		if (made.exitCode !== 0) {
			return;
		}

		const opened = await openSmime(source(new Uint8Array(made.stdout), "ben@example.org"));
		expect(opened?.state.signature.status).toBe("unknown");
		expect(opened?.state.smime?.signers[0]).toMatchObject({
			status: "untrusted",
			canTrust: false,
			reason: "The signature uses SHA-1, which is no longer safe",
		});
		await Bun.sleep(50);
		expect(keyring.certificates).toEqual([]);
	});

	test("the certificate of a verified sender is remembered and used to encrypt the reply", async () => {
		await trustRoot();
		const store = await start();
		await importOwnCertificate(file("ana.p12"), "import me");
		expect(await smimeReadiness("ana@example.org", ["ben@example.org"])).toEqual({
			hasCertificate: true,
			canSign: true,
			canEncrypt: true,
			missing: ["ben@example.org"],
		});
		await expect(encryptDraftSmime(draft)).rejects.toThrow("No S/MIME certificate was found for ben@example.org");

		const opened = await openSmime(source(benSigned(), "ben@example.org"));
		expect(opened?.state.signature.status).toBe("verified");
		await Bun.sleep(50);
		expect(JSON.parse(store.saved.get("contacts")!).certificates).toHaveLength(1);
		expect((await smimeReadiness("ana@example.org", ["Ben@Example.org"])).missing).toEqual([]);

		const sealed = await encryptDraftSmime(draft);
		expect(sealed.type).toBe("enveloped");
		writeFileSync(path("sealed.eml"), mail("ana@example.org", sealed));
		const inner = must(["cms", "-decrypt", "-in", "sealed.eml", "-recip", "ben.pem", "-inkey", "ben.key"]);
		expect(decoder.decode(inner)).toContain("multipart/signed");
		writeFileSync(path("inner.eml"), inner);
		const verified = openssl(["cms", "-verify", "-in", "inner.eml", "-CAfile", "root.pem", "-purpose", "smimesign"]);
		expect(verified.err).toContain("successful");
		expect(decoder.decode(verified.out)).toContain("protected-headers");

		const mine = await openSmime(source(file("sealed.eml"), "ana@example.org"));
		expect(mine?.state).toMatchObject({ kind: "decrypted", signature: { status: "verified" }, smime: { cipher: "AES-256-CBC", authenticated: false } });
		expect(decoder.decode(mine!.mime!)).toContain("protected-headers");
		await Bun.sleep(50);
		expect(keyring.certificates.map((item) => item.email)).toEqual(["ben@example.org"]);
	});

	test("mail encrypted by OpenSSL opens, and mail for someone else does not", async () => {
		await trustRoot();
		await start();
		await importOwnCertificate(file("ana.p12"), "import me");
		const signed = benSigned("Content-Type: text/plain\r\n\r\nFor Ana only\r\n");
		const toAna = must(["cms", "-encrypt", "-aes-256-gcm", "-from", "ben@example.org", "-to", "ana@example.org", "-subject", "Hi", "ana.pem"], signed);
		const opened = await openSmime(source(toAna, "ben@example.org"));
		expect(opened?.state).toMatchObject({
			kind: "decrypted",
			signature: { status: "verified", signer: "ben@example.org" },
			smime: { cipher: "AES-256-GCM", authenticated: true },
		});
		expect(decoder.decode(opened!.mime!)).toContain("For Ana only");

		const toBen = must(["cms", "-encrypt", "-aes-256-cbc", "-from", "x@example.org", "-to", "ben@example.org", "-subject", "Hi", "ben.pem"], signed);
		const refused = await openSmime(source(toBen, "x@example.org"));
		expect(refused?.state).toMatchObject({ kind: "locked", reason: "This message was encrypted for a certificate that is not on this device" });
		expect(refused?.mime).toBeUndefined();

		resetKeyring();
		resetSmime();
		await start("empty");
		const none = await openSmime(source(toAna, "ben@example.org"));
		expect(none?.state).toMatchObject({ kind: "locked", reason: "Import your S/MIME certificate under Settings to read this message" });
		expect(await openSmime(source(encoder.encode("Content-Type: text/plain\r\n\r\nHello\r\n"), "x@example.org"))).toBeNull();
	});

	test("certificates added by hand are checked before they are used", async () => {
		await trustRoot();
		await start();
		await importOwnCertificate(file("ana.p12"), "import me");
		expect(await importContactCertificates(file("ben.pem"))).toEqual(["ben@example.org"]);
		expect(await importContactCertificates(decoder.decode(file("cara.pem")))).toEqual(["cara@example.org"]);
		expect(await importContactCertificates(file("signer.pem"))).toEqual(["signer@example.org"]);
		await expect(importContactCertificates(file("root.pem"))).rejects.toThrow("No certificate with an email address");
		const status = (email: string) => smime.contacts.find((item) => item.email === email)?.status;
		expect(status("ben@example.org")).toBe("Trusted");
		expect(status("cara@example.org")).toBe("Issuer not trusted");
		expect(status("signer@example.org")).toBe("Cannot encrypt");
		expect((await smimeReadiness("ana@example.org", ["ben@example.org", "cara@example.org", "signer@example.org"])).missing).toEqual([
			"cara@example.org",
			"signer@example.org",
		]);

		const cara = smime.contacts.find((item) => item.email === "cara@example.org")!;
		expect(await contactCertificateText("cara@example.org", cara.fingerprint)).toContain("BEGIN CERTIFICATE");
		await setCertificateTrusted(cara.fingerprint, true);
		expect(status("cara@example.org")).toBe("Trusted by you");
		const sealed = await encryptDraftSmime({ ...draft, to: ["ben@example.org"], cc: ["cara@example.org"] });
		writeFileSync(path("both.eml"), mail("ana@example.org", sealed));
		expect(openssl(["cms", "-decrypt", "-in", "both.eml", "-recip", "cara.pem", "-inkey", "cara.key"]).ok).toBe(true);
		expect(openssl(["cms", "-decrypt", "-in", "both.eml", "-recip", "ben.pem", "-inkey", "ben.key"]).ok).toBe(true);

		await removeContactCertificate("cara@example.org", cara.fingerprint);
		expect(status("cara@example.org")).toBeUndefined();

		setSystemTime(new Date(Date.now() + 400 * 24 * 60 * 60 * 1000));
		await refreshSmime();
		expect(status("ben@example.org")).toBe("Expired");
		expect(smime.own[0]).toMatchObject({ status: "Expired", usable: false });
		expect(await smimeReadiness("ana@example.org", ["ben@example.org"])).toMatchObject({ canSign: false, canEncrypt: false, missing: ["ben@example.org"] });
		await expect(signDraft(draft)).rejects.toThrow("You have no valid S/MIME certificate for ana@example.org");
	});

	test("AES-256-GCM is used only when every recipient said they can read it", async () => {
		await trustRoot();
		await start();
		await importOwnCertificate(file("ana.p12"), "import me");
		expect((await encryptDraftSmime(draft, { selfOnly: true })).type).toBe("auth-enveloped");

		await importOwnCertificate(file("ben.p12"), "import me");
		const fromBen = await signDraft({ ...draft, from: { name: "Ben", address: "ben@example.org" }, to: ["ana@example.org"] });
		await removeOwnCertificate(smime.own.find((item) => item.emails[0] === "ben@example.org")!.fingerprint);
		const opened = await openSmime(source(mail("ben@example.org", fromBen), "ben@example.org"));
		expect(opened?.state.signature.status).toBe("verified");
		await Bun.sleep(50);
		expect(keyring.certificates).toMatchObject([{ email: "ben@example.org", authenticated: true, source: "message" }]);
		const sealed = await encryptDraftSmime(draft);
		expect(sealed.type).toBe("auth-enveloped");
		writeFileSync(path("gcm.eml"), mail("ana@example.org", sealed));
		expect(decoder.decode(must(["cms", "-decrypt", "-in", "gcm.eml", "-recip", "ben.pem", "-inkey", "ben.key"]))).toContain("multipart/signed");
	});
});
