import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	NotRecipientError,
	cmsKind,
	decryptEnveloped,
	encryptData,
	parseCertificate,
	readCertificates,
	readPkcs12,
	readPrivateKey,
	signData,
	validateChain,
	verifySigned,
	writePkcs12,
	type Certificate,
	type Identity,
} from "../src/index.ts";

const hasOpenssl = Bun.which("openssl") !== null;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const message = encoder.encode("Content-Type: text/plain; charset=utf-8\r\n\r\nRabbitMail interoperability ✓\r\n".repeat(40));
const KINDS = ["rsa", "p256", "p384", "p521", "ed25519"] as const;
type Kind = (typeof KINDS)[number];

describe.if(hasOpenssl)("OpenSSL", () => {
	let home = "";
	let legacy = false;
	let signable: readonly Kind[] = KINDS;
	let root: Certificate;
	let intermediate: Certificate;
	const identities = new Map<Kind, Identity>();
	const path = (name: string) => join(home, name);
	const openssl = (args: string[], input?: Uint8Array, env: Record<string, string> = {}) => {
		const result = Bun.spawnSync(["openssl", ...args], { cwd: home, stdin: input ?? "ignore", env: { ...process.env, ...env } });
		return { ok: result.exitCode === 0, out: new Uint8Array(result.stdout), err: result.stderr.toString() };
	};
	const must = (args: string[], input?: Uint8Array) => {
		const result = openssl(args, input);
		if (!result.ok) throw new Error(`openssl ${args.join(" ")}\n${result.err}`);
		return result.out;
	};
	const pem = async (name: string) => (await readCertificates(readFileSync(path(name))))[0]!;

	beforeAll(async () => {
		home = mkdtempSync(join(tmpdir(), "rabbitmail-smime-"));
		writeFileSync(
			path("extensions.cnf"),
			[
				"[ca]",
				"basicConstraints=critical,CA:TRUE,pathlen:0",
				"keyUsage=critical,keyCertSign,cRLSign",
				"extendedKeyUsage=emailProtection",
				"subjectKeyIdentifier=hash",
				...KINDS.flatMap((kind) => [
					`[${kind}]`,
					"basicConstraints=CA:FALSE",
					`keyUsage=critical,digitalSignature,${kind === "rsa" ? "keyEncipherment" : "keyAgreement"}`,
					"extendedKeyUsage=emailProtection",
					"subjectKeyIdentifier=hash",
					`subjectAltName=email:${kind}@example.org`,
				]),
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
		must(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.csr", "-subj", "/CN=Test Issuing CA/O=RabbitMail Test"]);
		must([
			"x509",
			"-req",
			"-in",
			"ca.csr",
			"-CA",
			"root.pem",
			"-CAkey",
			"root.key",
			"-CAcreateserial",
			"-out",
			"ca.pem",
			"-days",
			"3000",
			"-extfile",
			"extensions.cnf",
			"-extensions",
			"ca",
		]);
		const generate: Record<Kind, string[]> = {
			rsa: ["-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"],
			p256: ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"],
			p384: ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-384"],
			p521: ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-521"],
			ed25519: ["-algorithm", "ED25519"],
		};

		for (const kind of KINDS) {
			must(["genpkey", ...generate[kind], "-out", `${kind}.key`]);
			must(["req", "-new", "-key", `${kind}.key`, "-out", `${kind}.csr`, "-subj", `/CN=${kind} user/O=RabbitMail Test`]);
			must([
				"x509",
				"-req",
				"-in",
				`${kind}.csr`,
				"-CA",
				"ca.pem",
				"-CAkey",
				"ca.key",
				"-CAcreateserial",
				"-out",
				`${kind}.pem`,
				"-days",
				"700",
				"-extfile",
				"extensions.cnf",
				"-extensions",
				kind,
			]);
			const key = readPrivateKey(must(["pkcs8", "-topk8", "-nocrypt", "-in", `${kind}.key`, "-outform", "DER"]));
			identities.set(kind, { key, certificate: await pem(`${kind}.pem`) });
		}

		root = await pem("root.pem");
		intermediate = await pem("ca.pem");
		writeFileSync(path("message.eml"), message);
		legacy = openssl(["list", "-providers", "-provider", "legacy"]).ok;
		const edwards = openssl(["cms", "-sign", "-binary", "-in", "extensions.cnf", "-signer", "ed25519.pem", "-inkey", "ed25519.key", "-outform", "DER"]).ok;
		signable = edwards ? KINDS : KINDS.filter((kind) => kind !== "ed25519");
	});

	afterAll(() => {
		if (home) rmSync(home, { recursive: true, force: true });
	});

	test("certificates are read and a chain is trusted only up to a trusted root", async () => {
		const leaf = identities.get("rsa")!.certificate;
		expect(leaf.emails).toEqual(["rsa@example.org"]);
		expect(leaf.commonName).toBe("rsa user");
		expect(leaf.key.label).toBe("RSA 2048");
		expect(leaf.ca).toBe(false);
		expect(intermediate.ca).toBe(true);
		expect(intermediate.pathLength).toBe(0);
		expect(identities.get("p384")!.certificate.key.label).toBe("ECDSA P-384");
		const now = new Date();
		const trusted = await validateChain(leaf, [intermediate], [root], now);
		expect(trusted.trusted).toBe(true);
		expect(trusted.chain.map((item) => item.commonName)).toEqual(["rsa user", "Test Issuing CA", "Test Root"]);
		expect(await validateChain(leaf, [intermediate], [], now)).toMatchObject({ trusted: false, reason: "The issuer of the certificate is not trusted" });
		expect(await validateChain(leaf, [], [root], now)).toMatchObject({ trusted: false });
		expect(await validateChain(leaf, [intermediate], [root], new Date(Date.now() + 800 * 86_400_000))).toMatchObject({
			trusted: false,
			reason: "The certificate had expired",
		});
		expect(await validateChain(leaf, [intermediate], [root], new Date(Date.now() - 86_400_000))).toMatchObject({
			trusted: false,
			reason: "The certificate was not valid yet",
		});
		expect(await validateChain(root, [], [], now)).toMatchObject({ trusted: false, reason: "The certificate is self-signed" });

		for (const kind of KINDS) {
			expect((await validateChain(identities.get(kind)!.certificate, [intermediate], [root], now)).trusted).toBe(true);
		}
	});

	test("a chain is refused when an issuer may not issue, the chain is too long or the signature is forged", async () => {
		const leaf = identities.get("rsa")!;
		must(["req", "-new", "-key", "p256.key", "-out", "below.csr", "-subj", "/CN=below"]);
		must(["x509", "-req", "-in", "below.csr", "-CA", "rsa.pem", "-CAkey", "rsa.key", "-CAcreateserial", "-out", "below.pem", "-days", "30"]);
		const below = await pem("below.pem");
		expect(await validateChain(below, [leaf.certificate, intermediate], [root], new Date())).toMatchObject({
			trusted: false,
			reason: "A certificate in the chain may not issue certificates",
		});

		must(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "sub.key", "-out", "sub.csr", "-subj", "/CN=Too Deep CA"]);
		must([
			"x509",
			"-req",
			"-in",
			"sub.csr",
			"-CA",
			"ca.pem",
			"-CAkey",
			"ca.key",
			"-CAcreateserial",
			"-out",
			"sub.pem",
			"-days",
			"300",
			"-extfile",
			"extensions.cnf",
			"-extensions",
			"ca",
		]);
		must([
			"x509",
			"-req",
			"-in",
			"below.csr",
			"-CA",
			"sub.pem",
			"-CAkey",
			"sub.key",
			"-CAcreateserial",
			"-out",
			"deep.pem",
			"-days",
			"30",
			"-extfile",
			"extensions.cnf",
			"-extensions",
			"p256",
		]);
		expect(await validateChain(await pem("deep.pem"), [await pem("sub.pem"), intermediate], [root], new Date())).toMatchObject({
			trusted: false,
			reason: "The certificate chain is longer than its issuer allows",
		});

		const forged = Uint8Array.from(leaf.certificate.raw);
		forged[forged.length - 5] = forged[forged.length - 5]! ^ 1;
		expect(await validateChain(await parseCertificate(forged), [intermediate], [root], new Date())).toMatchObject({
			trusted: false,
			reason: "The certificate was not signed by its issuer",
		});

		must([
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			"other.key",
			"-out",
			"other.pem",
			"-subj",
			"/CN=Test Root/O=RabbitMail Test",
			"-days",
			"30",
		]);
		expect((await validateChain(leaf.certificate, [intermediate], [await pem("other.pem")], new Date())).trusted).toBe(false);
	});

	test("signatures made by OpenSSL are verified, and a changed message is caught", async () => {
		for (const kind of signable) {
			const base = [
				"cms",
				"-sign",
				"-binary",
				"-in",
				"message.eml",
				"-signer",
				`${kind}.pem`,
				"-inkey",
				`${kind}.key`,
				"-certfile",
				"ca.pem",
				"-outform",
				"DER",
			];
			const detached = await verifySigned(must(base), message);
			expect(detached.signers).toHaveLength(1);
			expect(detached.signers[0]).toMatchObject({ valid: true, weak: false });
			expect(detached.signers[0]!.certificate?.emails).toEqual([`${kind}@example.org`]);
			expect(detached.signers[0]!.signingTime).toBeInstanceOf(Date);
			expect(detached.certificates.map((item) => item.commonName).sort()).toEqual(["Test Issuing CA", `${kind} user`].sort());
			const changed = Uint8Array.from(message);
			changed[60] = changed[60]! ^ 1;
			expect((await verifySigned(must(base), changed)).signers[0]).toMatchObject({ valid: false, reason: "The message was changed after it was signed" });
			const opaque = await verifySigned(must([...base, "-nodetach"]));
			expect(opaque.signers[0]!.valid).toBe(true);
			expect(decoder.decode(opaque.content)).toBe(decoder.decode(message));
		}

		const bare = await verifySigned(
			must(["cms", "-sign", "-binary", "-noattr", "-in", "message.eml", "-signer", "rsa.pem", "-inkey", "rsa.key", "-outform", "DER"]),
			message,
		);
		expect(bare.signers[0]!.valid).toBe(true);
		const pss = await verifySigned(
			must(["cms", "-sign", "-binary", "-in", "message.eml", "-signer", "rsa.pem", "-inkey", "rsa.key", "-keyopt", "rsa_padding_mode:pss", "-outform", "DER"]),
			message,
		);
		expect(pss.signers[0]).toMatchObject({ valid: true, algorithm: "RSA-PSS with SHA-256" });
		const old = openssl(
			["cms", "-sign", "-binary", "-md", "sha1", "-in", "message.eml", "-signer", "rsa.pem", "-inkey", "rsa.key", "-outform", "DER"],
			undefined,
			{
				OPENSSL_ENABLE_SHA1_SIGNATURES: "1",
			},
		);
		if (old.ok) expect((await verifySigned(old.out, message)).signers[0]).toMatchObject({ valid: true, weak: true });
		const without = must(["cms", "-sign", "-binary", "-nocerts", "-in", "message.eml", "-signer", "rsa.pem", "-inkey", "rsa.key", "-outform", "DER"]);
		expect((await verifySigned(without, message)).signers[0]).toMatchObject({ valid: null, reason: "The certificate of the signer is not in the message" });
		expect((await verifySigned(without, message, [identities.get("rsa")!.certificate])).signers[0]!.valid).toBe(true);
		const streamed = must([
			"cms",
			"-sign",
			"-binary",
			"-stream",
			"-nodetach",
			"-in",
			"message.eml",
			"-signer",
			"p256.pem",
			"-inkey",
			"p256.key",
			"-outform",
			"DER",
		]);
		expect((await verifySigned(streamed)).signers[0]!.valid).toBe(true);
	});

	test("our signatures are accepted by OpenSSL with the chain we include", async () => {
		for (const kind of KINDS) {
			const identity = identities.get(kind)!;
			const ours = await signData({ content: message, identity, chain: [intermediate] });
			expect((await verifySigned(ours, message)).signers[0]).toMatchObject({ valid: true, weak: false });
			expect((await verifySigned(ours, encoder.encode("something else"))).signers[0]!.valid).toBe(false);

			if (signable.includes(kind)) {
				writeFileSync(path("ours.der"), ours);
				const verified = openssl([
					"cms",
					"-verify",
					"-binary",
					"-in",
					"ours.der",
					"-inform",
					"DER",
					"-content",
					"message.eml",
					"-CAfile",
					"root.pem",
					"-purpose",
					"smimesign",
				]);
				expect(verified.err).toContain("successful");
				expect(decoder.decode(verified.out)).toBe(decoder.decode(message));
				writeFileSync(path("other.eml"), encoder.encode("something else"));
				expect(openssl(["cms", "-verify", "-binary", "-in", "ours.der", "-inform", "DER", "-content", "other.eml", "-CAfile", "root.pem"]).ok).toBe(false);
			}

			const own = await verifySigned(await signData({ content: message, identity, detached: false }));
			expect(own.signers[0]!.valid).toBe(true);
			expect(own.signers[0]!.capabilities).toContain("2.16.840.1.101.3.4.1.46");
		}
	});

	test("messages encrypted by OpenSSL are decrypted", async () => {
		const everyone = [...identities.values()];
		const cases: Array<{ kind: Kind; args: string[]; cipher: string; authenticated: boolean; keyAlgorithm: string }> = [
			{ kind: "rsa", args: ["-aes-256-cbc"], cipher: "AES-256-CBC", authenticated: false, keyAlgorithm: "RSA" },
			{ kind: "rsa", args: ["-aes-128-cbc"], cipher: "AES-128-CBC", authenticated: false, keyAlgorithm: "RSA" },
			{ kind: "rsa", args: ["-aes-256-gcm"], cipher: "AES-256-GCM", authenticated: true, keyAlgorithm: "RSA" },
			{ kind: "rsa", args: ["-des3"], cipher: "Triple DES", authenticated: false, keyAlgorithm: "RSA" },
			{ kind: "rsa", args: ["-aes-256-cbc", "-stream"], cipher: "AES-256-CBC", authenticated: false, keyAlgorithm: "RSA" },
			{ kind: "p256", args: ["-aes-256-cbc"], cipher: "AES-256-CBC", authenticated: false, keyAlgorithm: "ECDH P-256" },
			{ kind: "p384", args: ["-aes-256-gcm"], cipher: "AES-256-GCM", authenticated: true, keyAlgorithm: "ECDH P-384" },
			{ kind: "p521", args: ["-aes-128-cbc"], cipher: "AES-128-CBC", authenticated: false, keyAlgorithm: "ECDH P-521" },
		];

		for (const item of cases) {
			const sealed = must(["cms", "-encrypt", "-binary", "-in", "message.eml", "-outform", "DER", ...item.args, `${item.kind}.pem`]);
			const opened = await decryptEnveloped(sealed, everyone);
			expect(decoder.decode(opened.content)).toBe(decoder.decode(message));
			expect(opened).toMatchObject({ cipher: item.cipher, authenticated: item.authenticated, keyAlgorithm: item.keyAlgorithm });
			expect(opened.recipient.emails).toEqual([`${item.kind}@example.org`]);
		}

		for (const options of [["rsa_padding_mode:oaep"], ["rsa_padding_mode:oaep", "rsa_oaep_md:sha256"]]) {
			const sealed = must([
				"cms",
				"-encrypt",
				"-binary",
				"-in",
				"message.eml",
				"-outform",
				"DER",
				"-aes-256-cbc",
				"-recip",
				"rsa.pem",
				...options.flatMap((option) => ["-keyopt", option]),
			]);
			expect((await decryptEnveloped(sealed, everyone)).keyAlgorithm).toBe("RSA-OAEP");
		}

		const byKeyId = must(["cms", "-encrypt", "-binary", "-keyid", "-in", "message.eml", "-outform", "DER", "-aes-256-cbc", "rsa.pem", "p256.pem"]);
		expect((await decryptEnveloped(byKeyId, [identities.get("p256")!])).keyAlgorithm).toBe("ECDH P-256");
		expect((await decryptEnveloped(byKeyId, [identities.get("rsa")!])).keyAlgorithm).toBe("RSA");
		const forOther = must(["cms", "-encrypt", "-binary", "-in", "message.eml", "-outform", "DER", "-aes-256-cbc", "p384.pem"]);
		await expect(decryptEnveloped(forOther, [identities.get("rsa")!, identities.get("p256")!])).rejects.toBeInstanceOf(NotRecipientError);
		const damaged = Uint8Array.from(must(["cms", "-encrypt", "-binary", "-in", "message.eml", "-outform", "DER", "-aes-256-gcm", "rsa.pem"]));
		damaged[damaged.length - 40] = damaged[damaged.length - 40]! ^ 1;
		await expect(decryptEnveloped(damaged, everyone)).rejects.toThrow("could not be decrypted");
		expect(cmsKind(forOther)).toBe("enveloped");
		expect(cmsKind(damaged)).toBe("auth-enveloped");
	});

	test("a wrong RSA key gives no hint about the padding", async () => {
		must(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "wrong.key"]);
		const wrong = readPrivateKey(must(["pkcs8", "-topk8", "-nocrypt", "-in", "wrong.key", "-outform", "DER"]));
		const sealed = must(["cms", "-encrypt", "-binary", "-in", "message.eml", "-outform", "DER", "-aes-256-cbc", "rsa.pem"]);
		await expect(decryptEnveloped(sealed, [{ key: wrong, certificate: identities.get("rsa")!.certificate }])).rejects.toThrow(
			"The message could not be decrypted",
		);
	});

	test("our encrypted messages are decrypted by OpenSSL", async () => {
		const certificates = KINDS.filter((kind) => kind !== "ed25519").map((kind) => identities.get(kind)!.certificate);

		for (const authenticated of [false, true]) {
			writeFileSync(path("sealed.der"), await encryptData({ content: message, recipients: certificates, authenticated }));

			for (const kind of KINDS.filter((item) => item !== "ed25519")) {
				const opened = openssl(["cms", "-decrypt", "-binary", "-in", "sealed.der", "-inform", "DER", "-recip", `${kind}.pem`, "-inkey", `${kind}.key`]);
				expect(opened.err).toBe("");
				expect(decoder.decode(opened.out)).toBe(decoder.decode(message));
			}

			const own = await decryptEnveloped(readFileSync(path("sealed.der")), [identities.get("p521")!]);
			expect(decoder.decode(own.content)).toBe(decoder.decode(message));
			expect(own.authenticated).toBe(authenticated);
		}

		await expect(encryptData({ content: message, recipients: [identities.get("ed25519")!.certificate] })).rejects.toThrow("cannot be used to encrypt");
	});

	test("PKCS #12 files from OpenSSL are opened, old and new", async () => {
		const base = ["pkcs12", "-export", "-inkey", "rsa.key", "-in", "rsa.pem", "-certfile", "ca.pem", "-name", "Rabbit"];
		const variants: Array<{ name: string; args: string[]; password: string; needsLegacy?: boolean }> = [
			{ name: "modern", args: [], password: "correct horse" },
			{ name: "empty password", args: [], password: "" },
			{ name: "unicode password", args: [], password: "geslo ščž ✓" },
			{ name: "sha384 mac", args: ["-macalg", "sha384"], password: "correct horse" },
			{ name: "sha512 mac", args: ["-macalg", "sha512", "-iter", "5000"], password: "correct horse" },
			{ name: "aes128", args: ["-keypbe", "AES-128-CBC", "-certpbe", "AES-128-CBC"], password: "correct horse" },
			{ name: "plain certificates", args: ["-certpbe", "NONE"], password: "correct horse" },
			{ name: "legacy", args: ["-legacy"], password: "correct horse", needsLegacy: true },
			{ name: "legacy empty password", args: ["-legacy"], password: "", needsLegacy: true },
			{ name: "triple des everywhere", args: ["-keypbe", "PBE-SHA1-3DES", "-certpbe", "PBE-SHA1-3DES", "-macalg", "sha1"], password: "correct horse" },
			{ name: "rc2 128", args: ["-legacy", "-certpbe", "PBE-SHA1-RC2-128"], password: "correct horse", needsLegacy: true },
		];

		for (const variant of variants) {
			if (variant.needsLegacy && !legacy) continue;
			const made = openssl([...base, ...variant.args, "-passout", `pass:${variant.password}`]);
			expect({ name: variant.name, err: made.ok ? "" : made.err }).toEqual({ name: variant.name, err: "" });
			const [identity] = await readPkcs12(made.out, variant.password);
			expect(identity!.certificate.fingerprint).toBe(identities.get("rsa")!.certificate.fingerprint);
			expect(identity!.chain.map((item) => item.commonName)).toEqual(["Test Issuing CA"]);
			expect((await verifySigned(await signData({ content: message, identity: identity! }), message)).signers[0]!.valid).toBe(true);
			await expect(readPkcs12(made.out, `${variant.password}x`)).rejects.toThrow("The password is not correct");
		}

		for (const kind of ["p256", "ed25519"] as const) {
			const made = must(["pkcs12", "-export", "-inkey", `${kind}.key`, "-in", `${kind}.pem`, "-passout", "pass:secret"]);
			const [identity] = await readPkcs12(made, "secret");
			expect(identity!.certificate.emails).toEqual([`${kind}@example.org`]);
			expect(identity!.key.type).toBe(kind === "p256" ? "ec" : "ed25519");
		}

		const strong = openssl([...base, "-pbmac1_pbkdf2", "-passout", "pass:correct horse"]);
		if (strong.ok) expect((await readPkcs12(strong.out, "correct horse"))[0]!.certificate.emails).toEqual(["rsa@example.org"]);
		const authority = must(["pkcs12", "-export", "-inkey", "ca.key", "-in", "ca.pem", "-passout", "pass:secret"]);
		await expect(readPkcs12(authority, "secret")).rejects.toThrow("The certificate in this file is for a certificate authority, not for a person");
		await expect(readPkcs12(encoder.encode("not a file"), "x")).rejects.toThrow();
	});

	test("PKCS #12 files we write are opened by OpenSSL and by us", async () => {
		const identity = identities.get("p256")!;
		const file = await writePkcs12({ ...identity, chain: [intermediate] }, "geslo ščž ✓");
		writeFileSync(path("ours.p12"), file);
		const listed = openssl(["pkcs12", "-in", "ours.p12", "-passin", "pass:geslo ščž ✓", "-nodes"]);
		expect(listed.ok).toBe(true);
		const text = decoder.decode(listed.out);
		expect(text).toContain("BEGIN PRIVATE KEY");
		expect(text.match(/BEGIN CERTIFICATE/gu)).toHaveLength(2);
		expect(openssl(["pkcs12", "-in", "ours.p12", "-passin", "pass:wrong", "-nodes"]).ok).toBe(false);
		const [back] = await readPkcs12(file, "geslo ščž ✓");
		expect(back!.certificate.fingerprint).toBe(identity.certificate.fingerprint);
		expect(back!.chain).toHaveLength(1);
		await expect(readPkcs12(file, "wrong")).rejects.toThrow("The password is not correct");
	}, 30_000);

	test("name constraints and the purpose of a certificate are enforced", async () => {
		writeFileSync(
			path("limits.cnf"),
			[
				"[constrained]",
				"basicConstraints=critical,CA:TRUE",
				"keyUsage=critical,keyCertSign",
				"nameConstraints=critical,permitted;email:example.org,excluded;email:blocked@example.org",
				"[inside]",
				"subjectAltName=email:ana@example.org",
				"[outside]",
				"subjectAltName=email:ana@elsewhere.net",
				"[blocked]",
				"subjectAltName=email:blocked@example.org",
				"[web]",
				"extendedKeyUsage=serverAuth",
				"subjectAltName=email:web@example.org",
				"[odd]",
				"1.2.3.4.5=critical,DER:0500",
				"subjectAltName=email:odd@example.org",
			].join("\n"),
		);
		must(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "limited.key", "-out", "limited.csr", "-subj", "/CN=Limited CA"]);
		must([
			"x509",
			"-req",
			"-in",
			"limited.csr",
			"-CA",
			"root.pem",
			"-CAkey",
			"root.key",
			"-CAcreateserial",
			"-out",
			"limited.pem",
			"-days",
			"300",
			"-extfile",
			"limits.cnf",
			"-extensions",
			"constrained",
		]);
		must(["req", "-new", "-key", "p256.key", "-out", "leaf.csr", "-subj", "/CN=leaf"]);
		const limited = await pem("limited.pem");
		const issue = async (section: string, issuer = "limited") => {
			must([
				"x509",
				"-req",
				"-in",
				"leaf.csr",
				"-CA",
				`${issuer}.pem`,
				"-CAkey",
				`${issuer}.key`,
				"-CAcreateserial",
				"-out",
				`${section}.pem`,
				"-days",
				"30",
				"-extfile",
				"limits.cnf",
				"-extensions",
				section,
			]);
			return validateChain(await pem(`${section}.pem`), [limited, intermediate], [root], new Date());
		};
		expect((await issue("inside")).trusted).toBe(true);
		expect(await issue("outside")).toMatchObject({ trusted: false, reason: "The issuer may not issue certificates for ana@elsewhere.net" });
		expect(await issue("blocked")).toMatchObject({ trusted: false, reason: "The issuer may not issue certificates for blocked@example.org" });
		expect(await issue("web", "ca")).toMatchObject({ trusted: false, reason: "The certificate is not meant for email" });
		expect(await issue("odd", "ca")).toMatchObject({ trusted: false, reason: "The certificate has a requirement this app does not understand" });
	});

	test("certificate files in PEM, DER and PKCS #7 form are read", async () => {
		expect((await readCertificates(readFileSync(path("rsa.pem")))).map((item) => item.commonName)).toEqual(["rsa user"]);
		expect((await readCertificates(must(["x509", "-in", "rsa.pem", "-outform", "DER"])))[0]!.emails).toEqual(["rsa@example.org"]);
		const bundle = must(["crl2pkcs7", "-nocrl", "-certfile", "rsa.pem", "-certfile", "ca.pem", "-outform", "DER"]);
		expect((await readCertificates(bundle)).map((item) => item.commonName).sort()).toEqual(["Test Issuing CA", "rsa user"]);
		const text = decoder.decode(must(["crl2pkcs7", "-nocrl", "-certfile", "rsa.pem", "-certfile", "ca.pem"]));
		expect(await readCertificates(text)).toHaveLength(2);
		expect(await readCertificates(`${decoder.decode(readFileSync(path("rsa.pem")))}\n${decoder.decode(readFileSync(path("ca.pem")))}`)).toHaveLength(2);
	});
});
