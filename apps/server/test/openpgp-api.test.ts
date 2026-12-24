import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { decrypt, encrypt, generateKey, readKey, summarize, wkdHash } from "@rabbitmail/openpgp";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { OpenPgpKeyRepository } from "../src/database/openpgp-key-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { composeRawMail } from "../src/mail/smtp-sender.ts";
import { parseOutgoingMailMessage } from "../src/mail/types.ts";

const origin = "https://mail.example.com";

describe("OpenPGP keys API", () => {
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let otherCookie: string;
	let fetched: string[];
	let internet: Map<string, Uint8Array>;

	const call = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json", ...extra },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	const wkd = (path: string, host: string) => app.handle(new Request(`http://localhost${path}`, { headers: { Host: host } }));

	beforeEach(async () => {
		fetched = [];
		internet = new Map();
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const domains = new DomainRepository(database);
		const administrator = (await new AdministratorRepository(database).bootstrap())!.administrator;
		await domains.markVerified((await domains.create(administrator.id, "example.com")).id);
		app = createServerApp(
			{ allowedOrigins: [origin] },
			{
				accounts,
				sessions,
				domains,
				openPgpKeys: new OpenPgpKeyRepository(database),
				fetchKey: async (url) => {
					fetched.push(url);
					return internet.get(url) ?? null;
				},
			},
		);
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const other = await accounts.create({
			email: "other@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		otherCookie = `rabbitmail_session=${(await sessions.create(other.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("publishes a key over WKD only for the owner's addresses", async () => {
		const generated = await generateKey({ name: "Info", email: "info@example.com" });
		const published = await call("PUT", "/api/v1/openpgp/published", { publicKey: generated.publicKey });

		expect(published.status).toBe(200);
		expect((await published.json()).published).toEqual([
			expect.objectContaining({ email: "info@example.com", fingerprint: generated.fingerprint, autocrypt: true }),
		]);

		const hash = await wkdHash("info");
		const direct = await wkd(`/.well-known/openpgpkey/hu/${hash}?l=info`, "example.com");
		expect(direct.status).toBe(200);
		expect(direct.headers.get("access-control-allow-origin")).toBe("*");
		expect(summarize(await readKey(new Uint8Array(await direct.arrayBuffer()))).fingerprint).toBe(generated.fingerprint);

		expect((await wkd(`/.well-known/openpgpkey/example.com/hu/${hash}`, "openpgpkey.example.com")).status).toBe(200);
		expect((await wkd(`/.well-known/openpgpkey/example.com/hu/${hash}`, "example.com")).status).toBe(404);
		expect((await wkd(`/.well-known/openpgpkey/hu/${hash}?l=info`, "other.example")).status).toBe(404);
		expect((await wkd(`/.well-known/openpgpkey/hu/${hash}?l=nobody`, "example.com")).status).toBe(404);
		expect((await wkd("/.well-known/openpgpkey/policy", "example.com")).status).toBe(200);

		const foreign = await generateKey({ name: "Someone", email: "someone@elsewhere.example" });
		expect((await call("PUT", "/api/v1/openpgp/published", { publicKey: foreign.publicKey })).status).toBe(400);
		expect((await call("PUT", "/api/v1/openpgp/published", { publicKey: generated.privateKey })).status).toBe(400);

		cookie = otherCookie;
		expect((await call("PUT", "/api/v1/openpgp/published", { publicKey: generated.publicKey })).status).toBe(400);
		expect((await call("DELETE", `/api/v1/openpgp/published/${generated.fingerprint}`)).status).toBe(200);
		expect((await wkd(`/.well-known/openpgpkey/hu/${hash}?l=info`, "example.com")).status).toBe(200);
	});

	test("removes a published key", async () => {
		const generated = await generateKey({ name: "Info", email: "info@example.com" });
		await call("PUT", "/api/v1/openpgp/published", { publicKey: generated.publicKey });
		const removed = await call("DELETE", `/api/v1/openpgp/published/${generated.fingerprint}`);

		expect((await removed.json()).published).toEqual([]);
		expect((await wkd(`/.well-known/openpgpkey/hu/${await wkdHash("info")}`, "example.com")).status).toBe(404);
	});

	test("finds keys locally first and then over WKD", async () => {
		const local = await generateKey({ name: "Info", email: "info@example.com" });
		await call("PUT", "/api/v1/openpgp/published", { publicKey: local.publicKey });
		const own = await (await call("GET", "/api/v1/openpgp/lookup?email=Info@Example.com")).json();

		expect(own.source).toBe("local");
		expect(summarize(await readKey(own.key)).fingerprint).toBe(local.fingerprint);
		expect(fetched).toEqual([]);

		const remote = await generateKey({ name: "Friend", email: "friend@remote.example", profile: "post-quantum" });
		const hash = await wkdHash("friend");
		internet.set(`https://remote.example/.well-known/openpgpkey/hu/${hash}?l=friend`, new TextEncoder().encode(remote.publicKey));
		const found = await (await call("GET", "/api/v1/openpgp/lookup?email=friend@remote.example")).json();

		expect(found.source).toBe("wkd");
		expect(summarize(await readKey(found.key)).fingerprint).toBe(remote.fingerprint);
		expect(fetched).toEqual([
			`https://openpgpkey.remote.example/.well-known/openpgpkey/remote.example/hu/${hash}?l=friend`,
			`https://remote.example/.well-known/openpgpkey/hu/${hash}?l=friend`,
		]);

		const missing = await (await call("GET", "/api/v1/openpgp/lookup?email=nobody@remote.example")).json();
		expect(missing).toEqual({ key: null, source: null });
		expect((await call("GET", "/api/v1/openpgp/lookup?email=not-an-address")).status).toBe(400);

		const mismatched = await generateKey({ name: "Wrong", email: "wrong@remote.example" });
		internet.set(`https://remote.example/.well-known/openpgpkey/hu/${await wkdHash("liar")}?l=liar`, new TextEncoder().encode(mismatched.publicKey));
		expect((await (await call("GET", "/api/v1/openpgp/lookup?email=liar@remote.example")).json()).key).toBeNull();
	});
});

describe("PGP/MIME composition", () => {
	test("wraps an armored message as multipart/encrypted", async () => {
		const recipient = await generateKey({ name: "Friend", email: "friend@example.org" });
		const armored = (await encrypt({ data: new TextEncoder().encode("Content-Type: text/plain\r\n\r\nSecret"), recipients: [recipient.key] })) as string;
		const message = parseOutgoingMailMessage({ to: ["friend@example.org"], bcc: ["hidden@example.org"], subject: "...", text: "", openpgp: armored });
		const composed = await composeRawMail({ displayName: "Rabbit User", email: "mail@example.com" }, message, new Date("2026-12-18T10:00:00Z"));
		const raw = new TextDecoder().decode(composed.raw);

		expect(raw).toMatch(/Content-Type: multipart\/encrypted;\s+protocol="application\/pgp-encrypted";\s+boundary=/u);
		expect(raw).toContain("Content-Type: application/pgp-encrypted");
		expect(raw).toContain("Version: 1");
		expect(raw).toContain("-----BEGIN PGP MESSAGE-----");
		expect(raw).toContain("From: Rabbit User <mail@example.com>");
		expect(raw).toContain("Subject: ...");
		expect(raw).not.toContain("hidden@example.org");
		expect(raw).not.toContain("Secret");

		const armoredPart = raw.slice(raw.indexOf("-----BEGIN PGP MESSAGE-----"), raw.indexOf("-----END PGP MESSAGE-----") + 25);
		expect(new TextDecoder().decode((await decrypt(armoredPart, [recipient.key])).data)).toContain("Secret");
	});

	test("rejects plaintext parts next to an encrypted body", () => {
		expect(() => parseOutgoingMailMessage({ to: ["a@example.org"], subject: "x", text: "", openpgp: "not armored" })).toThrow(TypeError);
		expect(() =>
			parseOutgoingMailMessage({
				to: ["a@example.org"],
				subject: "x",
				text: "",
				html: "<p>leak</p>",
				openpgp: "-----BEGIN PGP MESSAGE-----\n\nwx==\n-----END PGP MESSAGE-----\n",
			}),
		).toThrow(TypeError);
	});
});
