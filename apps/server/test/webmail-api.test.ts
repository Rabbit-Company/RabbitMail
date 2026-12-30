import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQL } from "bun";
import { generateKey, signDetached, verifyDetached } from "@rabbitmail/openpgp";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { decodeMailSummary, encodeMailSummary, type EncryptedVaultObject } from "@rabbitmail/protocol";
import { createStandardVault, createVault, decryptVaultObject, encryptVaultObject, unlockVault, unlockVaultWithKey } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { SignatureRepository } from "../src/database/signature-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const allowedOrigin = "https://mail.example.com";

interface MailboxState {
	messages: Array<{ id: string; folder: string; flags: string[] }>;
	unindexed: string[];
}

describe("webmail API", () => {
	let database: SQL;
	let standard: Account;
	let zeroAccess: Account;
	let sessions: SessionRepository;
	let objects: VaultObjectRepository;
	let delivery: EncryptedInboundMailDelivery;
	let app: ReturnType<typeof createServerApp>;
	let standardKey: string;
	let mailboxStore: ImapMailboxStore;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		sessions = new SessionRepository(database);
		const standardVault = await createStandardVault();
		standard = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standardVault.registration,
		});
		await vaultKeys.store(standard.id, standard.vaultRegistration, standardVault.vaultKey);
		standardKey = standardVault.vaultKey;
		zeroAccess = await accounts.create({
			email: "private@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("client-only master password")).registration,
		});
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const domain = await domains.create(administrator!.administrator.id, "example.com");
		await domains.markVerified(domain.id);

		for (const account of [standard, zeroAccess]) {
			await database`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domain.id}, ${account.id}, ${account.id}, ${new Date().toISOString()})
      `;
		}

		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 4 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		objects = new VaultObjectRepository(database);
		const messages = new EncryptedMessageStore(new MemoryBlobStore());
		mailboxStore = new ImapMailboxStore(database, objects, messages, quota);
		delivery = new EncryptedInboundMailDelivery(new HostedMailboxRepository(database), objects, messages, quota, "mail.example.com", 1024 * 1024);
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultKeys,
				vaultObjects: objects,
				encryptedMessages: messages,
				mailboxStore,
				signatures: new SignatureRepository(database),
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function receive(recipient: string, subject: string, junk = false) {
		await delivery.deliver(
			{
				sender: "sender@outside.example",
				recipients: [recipient],
				remoteAddress: "203.0.113.50",
				helo: "mx.outside.example",
				junk,
			},
			new TextEncoder().encode(`Subject: ${subject}\r\n\r\n${crypto.randomUUID()}\r\n`),
		);
	}

	async function cookieFor(account: Account) {
		return `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	}

	function call(method: string, path: string, cookie: string, body?: unknown, origin = allowedOrigin) {
		return app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: {
					Origin: origin,
					Cookie: cookie,
					...(body !== undefined && { "Content-Type": "application/json" }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	}

	async function state(cookie: string): Promise<MailboxState> {
		return (await call("GET", "/api/v1/mailbox", cookie)).json() as Promise<MailboxState>;
	}

	async function summaries(cookie: string, ids: string[]): Promise<Record<string, EncryptedVaultObject | null>> {
		const response = await call("POST", "/api/v1/vault/summaries", cookie, { ids });
		expect(response.status).toBe(200);
		return ((await response.json()) as { summaries: Record<string, EncryptedVaultObject | null> }).summaries;
	}

	test("stores an encrypted summary with every delivered message, for both mailbox types", async () => {
		await receive("info@example.com", "Standard hello");
		await receive("private@example.com", "Private hello");
		const standardRecord = (await objects.list(standard.id))[0]!;
		const privateRecord = (await objects.list(zeroAccess.id))[0]!;
		const standardSummary = (await summaries(await cookieFor(standard), [standardRecord.id]))[standardRecord.id]!;
		const privateSummary = (await summaries(await cookieFor(zeroAccess), [privateRecord.id, standardRecord.id]))[privateRecord.id]!;
		const standardVault = await unlockVaultWithKey(standard.vaultRegistration, standardKey);
		const privateVault = await unlockVault(zeroAccess.vaultRegistration, "client-only master password");

		expect(standardSummary.descriptor).toEqual({ ...standardRecord.descriptor, purpose: "summary" });
		expect(decodeMailSummary(await decryptVaultObject(standardVault, standardSummary))).toMatchObject({
			subject: "Standard hello",
			from: null,
			mailbox: "INBOX",
			flags: [],
		});
		expect(decodeMailSummary(await decryptVaultObject(privateVault, privateSummary)).subject).toBe("Private hello");
		expect(await summaries(await cookieFor(zeroAccess), [standardRecord.id])).toEqual({});
	});

	test("lets the client add a missing summary but never a foreign or second one", async () => {
		await receive("private@example.com", "Old mail");
		const record = (await objects.list(zeroAccess.id))[0]!;
		await database`UPDATE rabbitmail_vault_objects SET summary = NULL`;
		const cookie = await cookieFor(zeroAccess);
		const summary = {
			version: 1 as const,
			from: null,
			to: [],
			cc: [],
			bcc: [],
			replyTo: null,
			subject: "From the client",
			date: null,
			preview: "",
			messageId: null,
			inReplyTo: null,
			references: [],
			attachments: [],
			encrypted: false,
			source: "local" as const,
			mailbox: "INBOX",
			flags: [],
			internalDate: null,
			rawSize: 10,
		};
		const encrypt = (descriptor: typeof record.descriptor, registration = zeroAccess.vaultRegistration) =>
			encryptVaultObject(registration, descriptor, encodeMailSummary(summary));
		const put = async (value: unknown, id = record.id) => (await call("PUT", `/api/v1/vault/objects/${id}/summary`, cookie, { summary: value })).status;

		expect((await summaries(cookie, [record.id]))[record.id]).toBeNull();
		expect(await put(await encrypt({ ...record.descriptor, objectId: "other", purpose: "summary" }))).toBe(400);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "message" }))).toBe(400);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }, standard.vaultRegistration))).toBe(400);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }), "A".repeat(43))).toBe(404);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }))).toBe(204);

		summary.subject = "Second attempt";
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }))).toBe(204);

		const vault = await unlockVault(zeroAccess.vaultRegistration, "client-only master password");
		const stored = (await summaries(cookie, [record.id]))[record.id]!;
		expect(decodeMailSummary(await decryptVaultObject(vault, stored)).subject).toBe("From the client");
		expect(
			(await call("POST", "/api/v1/vault/objects", cookie, { object: await encrypt({ ...record.descriptor, objectId: "loose", purpose: "summary" }) })).status,
		).toBe(400);
	});

	test("saves drafts to the Drafts folder, keeps Bcc and replaces the previous version", async () => {
		await receive("info@example.com", "Keep me");
		const cookie = await cookieFor(standard);
		const inbox = (await state(cookie)).messages[0]!;
		const draft = {
			to: ["friend@remote.example"],
			bcc: ["hidden@remote.example"],
			subject: "",
			text: "First version",
			html: "<p>First <b>version</b></p>",
		};
		const save = async (body: unknown) => {
			const response = await call("POST", "/api/v1/mail/drafts", cookie, body);
			return { status: response.status, body: (await response.json()) as { draft?: { id: string } } };
		};

		const first = await save(draft);
		expect(first.status).toBe(200);
		const firstId = first.body.draft!.id;
		expect((await state(cookie)).messages.find((message) => message.id === firstId)).toMatchObject({ folder: "Drafts", flags: ["\\Draft", "\\Seen"] });

		const vault = await unlockVaultWithKey(standard.vaultRegistration, standardKey);
		const raw = new TextDecoder().decode((await mailboxStore.load(standard.id, vault, firstId))!);
		expect(raw).toContain("Bcc: hidden@remote.example");
		expect(raw).toContain("text/html");

		const second = await save({ ...draft, draftId: firstId, text: "Second version" });
		const secondId = second.body.draft!.id;
		const drafts = (await state(cookie)).messages.filter((message) => message.folder === "Drafts");
		expect(drafts.map((message) => message.id)).toEqual([secondId]);

		expect((await save({ ...draft, draftId: inbox.id })).status).toBe(200);
		expect((await state(cookie)).messages.some((message) => message.id === inbox.id)).toBe(true);

		expect((await save({ ...draft, to: ["not an address"] })).status).toBe(400);
		expect((await save({ ...draft, draftId: "../../etc" })).status).toBe(400);
		expect((await save({ to: [], subject: "", text: "" })).status).toBe(200);
	});

	test("keeps a draft that was encrypted on the device as it is, without a readable copy", async () => {
		const cookie = await cookieFor(standard);
		const armored = "-----BEGIN PGP MESSAGE-----\n\nwV4DdraftsOnlyForTheWriter\n=abcd\n-----END PGP MESSAGE-----\n";
		const save = async (body: unknown) => {
			const response = await call("POST", "/api/v1/mail/drafts", cookie, body);
			return { status: response.status, body: (await response.json()) as { draft?: { id: string } } };
		};
		const saved = await save({ to: ["friend@remote.example"], bcc: ["hidden@remote.example"], subject: "...", text: "", openpgp: armored });
		expect(saved.status).toBe(200);

		const vault = await unlockVaultWithKey(standard.vaultRegistration, standardKey);
		const raw = new TextDecoder().decode((await mailboxStore.load(standard.id, vault, saved.body.draft!.id))!);
		expect(raw).toContain("multipart/encrypted");
		expect(raw).toContain("wV4DdraftsOnlyForTheWriter");
		expect(raw).toContain("Subject: ...");
		expect(raw).toContain("Bcc: hidden@remote.example");
		expect((await state(cookie)).messages.find((message) => message.id === saved.body.draft!.id)).toMatchObject({ folder: "Drafts" });

		expect((await save({ to: [], subject: "...", text: "", openpgp: armored })).status).toBe(200);
		expect((await save({ to: [], subject: "...", text: "", openpgp: "not armored" })).status).toBe(400);
		expect((await save({ to: [], subject: "...", text: "", html: "<p>Readable</p>", openpgp: armored })).status).toBe(400);
		expect((await save({ to: [], subject: "...", text: "", attachments: [], openpgp: armored })).status).toBe(400);
	});

	test.if(Bun.which("openssl") !== null)("keeps S/MIME mail byte for byte, so the signature still matches and the recipient can decrypt it", async () => {
		const home = mkdtempSync(join(tmpdir(), "rabbitmail-smime-"));
		const openssl = (args: string[], input?: Uint8Array) => {
			const result = Bun.spawnSync(["openssl", ...args], { cwd: home, stdin: input ?? "ignore" });
			if (result.exitCode !== 0) throw new Error(`openssl ${args.join(" ")}\n${result.stderr.toString()}`);
			return new Uint8Array(result.stdout);
		};

		try {
			const cookie = await cookieFor(standard);
			const content = "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nSee you at nine\r\n.\r\n  From here on  \r\n";
			openssl([
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				"key.pem",
				"-out",
				"cert.pem",
				"-subj",
				"/CN=Standard",
				"-addext",
				"subjectAltName=email:standard@rabbit.example",
			]);
			const signature = openssl(["cms", "-sign", "-binary", "-signer", "cert.pem", "-inkey", "key.pem", "-outform", "DER"], new TextEncoder().encode(content));
			const sealed = openssl(["cms", "-encrypt", "-binary", "-aes-256-cbc", "-outform", "DER", "cert.pem"], new TextEncoder().encode(content));
			const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
			const save = async (smime: unknown, extra: Record<string, unknown> = {}) => {
				const response = await call("POST", "/api/v1/mail/drafts", cookie, { to: ["friend@remote.example"], subject: "Plans", text: "", smime, ...extra });
				return { status: response.status, body: (await response.json()) as { draft?: { id: string } } };
			};
			const vault = await unlockVaultWithKey(standard.vaultRegistration, standardKey);
			const stored = async (id: string) => (await mailboxStore.load(standard.id, vault, id))!;

			const signed = await save({ type: "signed", data: base64(signature), content, micalg: "sha-256" });
			expect(signed.status).toBe(200);
			const signedRaw = await stored(signed.body.draft!.id);
			const signedText = new TextDecoder().decode(signedRaw);
			expect(signedText).toContain('multipart/signed; protocol="application/pkcs7-signature"');
			expect(signedText).toContain("micalg=sha-256");
			expect(signedText).toContain("Subject: Plans");
			expect(new TextDecoder().decode(openssl(["cms", "-verify", "-noverify", "-inform", "SMIME"], signedRaw))).toBe(content);

			const enveloped = await save({ type: "enveloped", data: base64(sealed) });
			expect(enveloped.status).toBe(200);
			const envelopedRaw = await stored(enveloped.body.draft!.id);
			expect(new TextDecoder().decode(envelopedRaw)).toContain("application/pkcs7-mime; smime-type=enveloped-data");
			expect(new TextDecoder().decode(openssl(["cms", "-decrypt", "-inform", "SMIME", "-recip", "cert.pem", "-inkey", "key.pem"], envelopedRaw))).toBe(content);

			const refused: Array<[unknown, Record<string, unknown>?]> = [
				[{ type: "enveloped", data: base64(signature) }],
				[{ type: "signed", data: base64(sealed), content, micalg: "sha-256" }],
				[{ type: "signed", data: base64(signature), micalg: "sha-256" }],
				[{ type: "signed", data: base64(signature), content, micalg: "sha1" }],
				[{ type: "signed", data: base64(signature), content: content.replaceAll("\r\n", "\n"), micalg: "sha-256" }],
				[{ type: "signed", data: base64(signature), content: `${content}Caf\u00e9\r\n`, micalg: "sha-256" }],
				[{ type: "signed", data: base64(signature), content: `Subject: Plans\r\n\r\n${content}`, micalg: "sha-256" }],
				[{ type: "signed", data: base64(signature), content: `${content}${"x".repeat(999)}\r\n`, micalg: "sha-256" }],
				[{ type: "enveloped", data: base64(sealed), content }],
				[{ type: "enveloped", data: `${base64(sealed)}\r\nBcc: x@remote.example` }],
				[{ type: "enveloped", data: "" }],
				[{ type: "other", data: base64(sealed) }],
				[{ type: "enveloped", data: base64(sealed), extra: true }],
				["text"],
				[{ type: "enveloped", data: base64(sealed) }, { html: "<p>Readable</p>" }],
				[{ type: "enveloped", data: base64(sealed) }, { attachments: [] }],
				[{ type: "enveloped", data: base64(sealed) }, { openpgp: "-----BEGIN PGP MESSAGE-----\n\nwV4D\n-----END PGP MESSAGE-----\n" }],
			];

			for (const [smime, extra] of refused) {
				expect((await save(smime, extra)).status).toBe(400);
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("keeps mail signed with OpenPGP byte for byte, so the signature still matches", async () => {
		const cookie = await cookieFor(standard);
		const content = "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nSee you at nine\r\n.\r\n  From here on  \r\n";
		const { key } = await generateKey({ email: "standard@rabbit.example" });
		const signature = await signDetached(new TextEncoder().encode(content), key);
		const body = { content, signature, micalg: "pgp-sha512" };
		const save = async (openpgpSigned: unknown, extra: Record<string, unknown> = {}) => {
			const response = await call("POST", "/api/v1/mail/drafts", cookie, {
				to: ["friend@remote.example"],
				subject: "Plans",
				text: "",
				openpgpSigned,
				...extra,
			});
			return { status: response.status, body: (await response.json()) as { draft?: { id: string } } };
		};
		const vault = await unlockVaultWithKey(standard.vaultRegistration, standardKey);
		const saved = await save(body);
		expect(saved.status).toBe(200);
		const text = new TextDecoder().decode((await mailboxStore.load(standard.id, vault, saved.body.draft!.id))!);
		expect(text).toContain('multipart/signed; protocol="application/pgp-signature"');
		expect(text).toContain("micalg=pgp-sha512");
		expect(text).toContain("Subject: Plans");
		const marker = /boundary="([^"]+)"/u.exec(text)![1]!;
		const parts = text.split(`--${marker}`);
		expect(parts).toHaveLength(4);
		const part = parts[1]!.slice(2, -2);
		expect(part).toBe(content);
		expect(parts[2]).toContain("Content-Type: application/pgp-signature;");
		const armored = parts[2]!.slice(parts[2]!.indexOf("-----BEGIN PGP SIGNATURE-----"));
		expect((await verifyDetached(new TextEncoder().encode(part), armored, [key]))[0]?.valid).toBe(true);
		expect((await verifyDetached(new TextEncoder().encode(part.replace("nine", "ten")), armored, [key]))[0]?.valid).toBe(false);

		const refused: Array<[unknown, Record<string, unknown>?]> = [
			[{ content, signature }],
			[{ content, signature, micalg: "pgp-sha1" }],
			[{ content, signature, micalg: "sha-256" }],
			[{ signature, micalg: "pgp-sha512" }],
			[{ content: content.replaceAll("\r\n", "\n"), signature, micalg: "pgp-sha512" }],
			[{ content: `${content}Caf\u00e9\r\n`, signature, micalg: "pgp-sha512" }],
			[{ content: `Subject: Plans\r\n\r\n${content}`, signature, micalg: "pgp-sha512" }],
			[{ content, signature: "", micalg: "pgp-sha512" }],
			[{ content, signature: signature.replace("SIGNATURE", "MESSAGE"), micalg: "pgp-sha512" }],
			[{ content, signature: `${signature}\r\nBcc: x@remote.example\r\n`, micalg: "pgp-sha512" }],
			[{ content, signature: `${signature}${signature}`, micalg: "pgp-sha512" }],
			[{ content, signature: signature.replace("\r\n\r\n", `\r\n\r\n${"A".repeat(64)}\r\n`.repeat(2100)), micalg: "pgp-sha512" }],
			[{ ...body, extra: true }],
			["text"],
			[body, { html: "<p>Readable</p>" }],
			[body, { attachments: [] }],
			[body, { openpgp: "-----BEGIN PGP MESSAGE-----\n\nwV4D\n-----END PGP MESSAGE-----\n" }],
			[body, { smime: { type: "enveloped", data: "MIIB" } }],
		];

		for (const [index, [openpgpSigned, extra]] of refused.entries()) {
			expect([index, (await save(openpgpSigned, extra)).status]).toEqual([index, 400]);
		}
	});

	test("stores one signature per account", async () => {
		const cookie = await cookieFor(standard);
		const signature = async () => ((await (await call("GET", "/api/v1/settings/signature", cookie)).json()) as { signature: string }).signature;

		expect(await signature()).toBe("");
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "<b>Info</b>" })).status).toBe(200);
		expect(await signature()).toBe("<b>Info</b>");
		expect(((await (await call("GET", "/api/v1/settings/signature", await cookieFor(zeroAccess))).json()) as { signature: string }).signature).toBe("");
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "x".repeat(20_001) })).status).toBe(200);
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "x".repeat(256_001) })).status).toBe(400);
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "" })).status).toBe(200);
		expect(await signature()).toBe("");
	});
});
