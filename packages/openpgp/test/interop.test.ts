import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	autocryptKey,
	decrypt,
	encrypt,
	exportPrivateKey,
	exportPublicKey,
	generateKey,
	readKey,
	signDetached,
	unlockKey,
	verifyCleartext,
	verifyDetached,
	type PgpKey,
} from "../src/index.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const text = "RabbitMail interoperability ✓\n".repeat(64);
const hasGpg = Bun.which("gpg") !== null;
const hasSq = Bun.which("sq") !== null;

function run(command: string[], env: Record<string, string | undefined>, input?: string | Uint8Array): { ok: boolean; out: string; err: string } {
	const result = Bun.spawnSync(command, { env, stdin: input === undefined ? "ignore" : typeof input === "string" ? encoder.encode(input) : input });
	return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() };
}

const gpgHomes: string[] = [];

function gpgEnv(): Record<string, string | undefined> {
	const home = mkdtempSync(join(tmpdir(), "rabbitmail-gpg-"));
	gpgHomes.push(home);
	return { ...process.env, GNUPGHOME: home };
}

afterAll(() => {
	for (const home of gpgHomes.splice(0)) {
		Bun.spawnSync(["gpgconf", "--homedir", home, "--kill", "all"], { stdout: "ignore", stderr: "ignore" });
		rmSync(home, { recursive: true, force: true });
	}
});

describe.if(hasGpg)("GnuPG", () => {
	const env = gpgEnv();
	const gpg = (args: string[], input?: string | Uint8Array, passphrase = "") =>
		run(["gpg", "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", passphrase, "--trust-model", "always", ...args], env, input);
	const make = (userId: string, algorithm: string) => {
		gpg(["--quick-gen-key", userId, algorithm, algorithm === "future-default" ? "default" : "sign,cert", "never"]);
		if (algorithm !== "future-default") {
			const fingerprint = /fpr:+([0-9A-F]+):/u.exec(gpg(["--with-colons", "--list-keys", userId]).out)![1]!;
			gpg(["--quick-add-key", fingerprint, algorithm, "encr", "never"]);
		}
	};

	test("keys and messages work in both directions", async () => {
		const ours = await generateKey({ name: "Rabbit", email: "rabbit@example.org" });
		expect(gpg(["--import"], ours.privateKey).ok).toBe(true);
		expect(gpg(["--check-sigs", "rabbit@example.org"]).out).not.toContain("sig-");

		for (const [address, algorithm] of [
			["alice@example.org", "future-default"],
			["rsa@example.org", "rsa3072"],
			["nist@example.org", "nistp384"],
		] as const) {
			make(`Test <${address}>`, algorithm);
			const publicKey = await readKey(gpg(["--armor", "--export", address]).out);
			const secretKey = await readKey(gpg(["--armor", "--export-secret-keys", address]).out);
			await unlockKey(secretKey);

			const outgoing = await encrypt({ data: encoder.encode(text), recipients: [publicKey], signingKey: ours.key });
			const opened = gpg(["--decrypt"], outgoing as string);
			expect(opened.out).toBe(text);
			expect(opened.err).toContain('Good signature from "Rabbit');

			const incoming = gpg(["--armor", "--sign", "--encrypt", "--local-user", address, "--recipient", address, "--recipient", "rabbit@example.org"], text);
			for (const reader of [secretKey, ours.key]) {
				const result = await decrypt(incoming.out, [reader], [publicKey]);
				expect(decoder.decode(result.data)).toBe(text);
				expect(result.signatures[0]?.valid).toBe(true);
			}
		}
	}, 120_000);

	test("signatures and protected keys", async () => {
		const ours = await generateKey({ name: "Signer", email: "signer@example.org" });
		const dir = env.GNUPGHOME!;
		writeFileSync(join(dir, "data"), text);
		writeFileSync(join(dir, "data.asc"), await signDetached(encoder.encode(text), ours.key));
		gpg(["--import"], exportPublicKey(ours.key));
		expect(gpg(["--verify", join(dir, "data.asc"), join(dir, "data")]).ok).toBe(true);

		make("Alice <alice2@example.org>", "future-default");
		const alice = await readKey(gpg(["--armor", "--export", "alice2@example.org"]).out);
		expect(
			(await verifyDetached(encoder.encode(text), gpg(["--armor", "--detach-sign", "--local-user", "alice2@example.org"], text).out, [alice]))[0]?.valid,
		).toBe(true);
		expect(
			(await verifyCleartext(gpg(["--clearsign", "--local-user", "alice2@example.org"], "Line one  \nLine two\n").out, [alice])).signatures[0]?.valid,
		).toBe(true);

		gpg(["--quick-gen-key", "Protected <protected@example.org>", "future-default", "default", "never"], undefined, "hunter2");
		const exported = run(
			["gpg", "--batch", "--pinentry-mode", "loopback", "--passphrase", "hunter2", "--armor", "--export-secret-keys", "protected@example.org"],
			env,
		).out;
		const protectedKey = await readKey(exported);
		await expect(unlockKey(protectedKey, "nope")).rejects.toThrow();
		await unlockKey(protectedKey, "hunter2");

		const ourExport = await exportPrivateKey(ours.key, "export pass");
		const fresh = gpgEnv();
		expect(run(["gpg", "--batch", "--pinentry-mode", "loopback", "--passphrase", "export pass", "--import"], fresh, ourExport).ok).toBe(true);
	}, 120_000);
});

describe.if(hasSq)("Sequoia", () => {
	const dir = mkdtempSync(join(tmpdir(), "rabbitmail-sq-"));
	const sq = (args: string[], input?: string) => run(["sq", "--home", "none", "--batch", ...args], process.env, input);

	for (const suite of ["cv25519", "cv448", "mldsa65-ed25519", "mldsa87-ed448"]) {
		test(`version 6 ${suite} keys`, async () => {
			const keyFile = join(dir, `${suite}.key`);
			expect(
				sq([
					"key",
					"generate",
					"--shared-key",
					"--without-password",
					"--email",
					`${suite}@example.org`,
					"--profile",
					"rfc9580",
					"--cipher-suite",
					suite,
					"--output",
					keyFile,
					"--rev-cert",
					join(dir, `${suite}.rev`),
				]).ok,
			).toBe(true);
			const theirSecret = await readKey(readFileSync(keyFile));
			await unlockKey(theirSecret);
			const theirs = await readKey(exportPublicKey(theirSecret));

			for (const profile of ["curve25519", "post-quantum"] as const) {
				const ours = await generateKey({ name: "Rabbit", email: `${profile}@example.org`, profile });
				const ourCert = join(dir, `${suite}-${profile}.cert`);
				writeFileSync(ourCert, ours.publicKey);
				writeFileSync(join(dir, "message.asc"), await encrypt({ data: encoder.encode(text), recipients: [theirs], signingKey: ours.key }));
				const opened = sq(["decrypt", "--recipient-file", keyFile, "--signer-file", ourCert, join(dir, "message.asc")]);
				expect(opened.err).toBe(opened.ok ? opened.err : "");
				expect(opened.out).toBe(text);

				const incoming = sq(["encrypt", "--for-file", ourCert, "--signer-file", keyFile, "--profile", "rfc9580"], text);
				const result = await decrypt(incoming.out, [ours.key], [theirs]);
				expect(decoder.decode(result.data)).toBe(text);
				expect(result.signatures[0]?.valid).toBe(true);
				expect(result.signatures[0]?.signingKey?.version).toBe(6);
				expect(result.signatures[0]?.signingKey?.postQuantum).toBe(suite.startsWith("mldsa"));
			}
		}, 120_000);
	}
});

describe.if(hasGpg && hasSq)("Mixed recipients", () => {
	test("GnuPG and post-quantum recipients need separate messages", async () => {
		const env = gpgEnv();
		run(
			["gpg", "--batch", "--pinentry-mode", "loopback", "--passphrase", "", "--quick-gen-key", "Old <old@example.org>", "future-default", "default", "never"],
			env,
		);
		const old = await readKey(run(["gpg", "--batch", "--armor", "--export", "old@example.org"], env).out);
		const dir = mkdtempSync(join(tmpdir(), "rabbitmail-sq-"));
		const keyFile = join(dir, "pq.key");
		run(
			[
				"sq",
				"--home",
				"none",
				"--batch",
				"key",
				"generate",
				"--shared-key",
				"--without-password",
				"--email",
				"pq@example.org",
				"--profile",
				"rfc9580",
				"--cipher-suite",
				"mldsa87-ed448",
				"--output",
				keyFile,
				"--rev-cert",
				join(dir, "pq.rev"),
			],
			process.env,
		);
		const pq: PgpKey = await readKey(readFileSync(keyFile));
		await expect(encrypt({ data: encoder.encode(text), recipients: [old, await readKey(exportPublicKey(pq))] })).rejects.toThrow("separate messages");
		writeFileSync(join(dir, "pq.asc"), await encrypt({ data: encoder.encode(text), recipients: [await readKey(exportPublicKey(pq))] }));
		const opened = run(["sq", "--home", "none", "--batch", "decrypt", "--recipient-file", keyFile, join(dir, "pq.asc")], process.env);
		expect(opened.out).toBe(text);
	}, 120_000);
});

describe.if(hasGpg)("GnuPG and Autocrypt", () => {
	const env = gpgEnv();
	const gpg = (args: string[], input?: string | Uint8Array) => run(["gpg", "--batch", "--yes", "--trust-model", "always", ...args], env, input);

	test("GnuPG imports Autocrypt keydata and encrypts to it", async () => {
		const ours = await generateKey({ name: "Rabbit", email: "autocrypt@example.org" });
		const minimal = autocryptKey(ours.key, "autocrypt@example.org")!;
		expect(gpg(["--import"], minimal.keydata).ok).toBe(true);
		expect(gpg(["--check-sigs", "autocrypt@example.org"]).out).not.toContain("sig-");
		const encrypted = gpg(["--armor", "--encrypt", "--recipient", "autocrypt@example.org"], text);
		expect(encrypted.ok).toBe(true);
		const opened = await decrypt(encrypted.out, [ours.key]);
		expect(decoder.decode(opened.data)).toBe(text);
	});

	test("keys made by GnuPG give Autocrypt keydata", async () => {
		expect(
			gpg(["--passphrase", "", "--pinentry-mode", "loopback", "--quick-gen-key", "Made <made@example.org>", "future-default", "default", "never"]).ok,
		).toBe(true);
		const exported = await readKey(gpg(["--armor", "--export", "made@example.org"]).out);
		const minimal = autocryptKey(exported, "made@example.org")!;
		expect(minimal).not.toBeNull();
		expect((await readKey(minimal.keydata)).subkeys).toHaveLength(1);
	});
});
