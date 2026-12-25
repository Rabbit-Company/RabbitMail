import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import type { SQL } from "bun";
import { EdgeLinkServer, newPairingCode, pairingDigest, startMailAppRelay } from "@rabbitmail/edge-link";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { CertificateRepository } from "../src/database/certificate-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { EdgeRepository } from "../src/database/edge-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { startImapListener, type StandardMailboxAccess } from "../src/imap/listener.ts";
import type { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import { EdgeManager } from "../src/services/edge-manager.ts";
import { MailApps } from "../src/services/mail-apps.ts";

const defaults = { defaultStorageLimitBytes: 1024 ** 3, freeMonthlySendLimit: 100, registrationRequiresInvite: true };

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (!check()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out");
		}

		await Bun.sleep(10);
	}
}

describe("mail apps", () => {
	let database: SQL;
	let cipher: SecretCipher;
	let directory: string;
	const stops: Array<() => unknown> = [];

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		directory = await mkdtemp(join(tmpdir(), "rabbitmail-mail-apps-"));
	});

	afterEach(async () => {
		for (const stop of stops.splice(0).reverse()) {
			await stop();
		}

		await database.close({ timeout: 0 });
		await rm(directory, { recursive: true, force: true });
	});

	async function certificate(hostname: string): Promise<{ cert: string; key: string }> {
		const key = join(directory, "key.pem");
		const cert = join(directory, "cert.pem");
		const process = Bun.spawn(
			[
				"openssl",
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:P-256",
				"-nodes",
				"-days",
				"90",
				"-subj",
				`/CN=${hostname}`,
				"-addext",
				`subjectAltName=DNS:${hostname}`,
				"-keyout",
				key,
				"-out",
				cert,
			],
			{ stdout: "ignore", stderr: "ignore" },
		);
		expect(await process.exited).toBe(0);
		return { cert: await Bun.file(cert).text(), key: await Bun.file(key).text() };
	}

	test("keeps the certificate encrypted and uses it only while automatic certificates are on", async () => {
		const store = new CertificateRepository(database, cipher);
		const material = await certificate("imap.example.com");
		await store.saveCertificate(material);
		await store.saveCertificate(material);
		const rows = await database<Array<{ envelope: string }>>`SELECT envelope FROM rabbitmail_certificates`;
		expect(rows).toHaveLength(1);
		expect(Buffer.from(rows[0]!.envelope, "base64").toString("latin1")).not.toContain("PRIVATE KEY");

		const unavailableCa = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Not found", { status: 404 }) });
		stops.push(() => unavailableCa.stop(true));
		const mailApps = new MailApps({
			defaultHost: "mail.example.com",
			directoryUrl: `http://127.0.0.1:${unavailableCa.port}/directory`,
			store,
			edges: { setMailAppPorts: () => undefined, publishChallenge: async () => undefined },
		});
		stops.push(() => mailApps.stop());
		await mailApps.apply({});
		expect(mailApps.host).toBe("mail.example.com");
		expect(mailApps.tls()).toBeUndefined();

		await mailApps.apply({ mailAppHost: "imap.example.com", automaticCertificate: true });
		expect(mailApps.host).toBe("imap.example.com");
		expect(mailApps.tls()).toEqual(material);
		expect(mailApps.certificateStatus()).toMatchObject({ hostname: "imap.example.com", state: "ready" });

		await mailApps.apply({ mailAppHost: "other.example.com", automaticCertificate: true });
		expect(mailApps.tls()).toBeUndefined();
		await until(() => mailApps.certificateStatus()?.state === "failed");
		expect(mailApps.certificateStatus()?.nextAttemptAt).not.toBeNull();

		await mailApps.apply({ mailAppHost: "imap.example.com" });
		expect(mailApps.tls()).toBeUndefined();
		expect(mailApps.certificateStatus()).toBeNull();
	});

	test("lets a mail app reach IMAP over TLS through an edge server that never sees the key", async () => {
		const store = new CertificateRepository(database, cipher);
		const material = await certificate("imap.example.com");
		await store.saveCertificate(material);
		const code = newPairingCode();
		const digest = await pairingDigest(code);
		const edge = new EdgeLinkServer({
			hostname: "127.0.0.1",
			port: 0,
			edgeHostname: "mx1.example.net",
			version: "test",
			pairingDigest: () => digest,
			mailApps: true,
		}).start();
		const relay = await startMailAppRelay(edge, { hostname: "127.0.0.1", ports: { imap: 0 } });
		const edges = new EdgeRepository(database, cipher);
		await edges.create({ name: "Edge", address: `ws://127.0.0.1:${edge.port}`, hostname: "mx1.example.net", pairingCode: code });
		const manager = new EdgeManager(
			edges,
			new LocalInbound({
				acceptsRecipient: async () => false,
				deliver: async (envelope) => ({ id: "x", recipients: envelope.recipients.map((email) => ({ email, delivered: false })) }),
			}),
			{ serverName: "mail.example.com", maxMessageBytes: () => 1024 * 1024, maxRecipients: 10 },
		);
		await manager.start();
		const mailApps = new MailApps({ defaultHost: "mail.example.com", directoryUrl: "http://127.0.0.1:1/directory", store, edges: manager });
		const addresses: string[] = [];
		const imap = await startImapListener(
			{ authenticate: async () => null, open: async () => null } as unknown as StandardMailboxAccess,
			{} as ImapMailboxStore,
			{
				hostname: "127.0.0.1",
				port: 0,
				maxMessageBytes: 1024 * 1024,
				tls: () => mailApps.tls(),
				trustedProxy: (address) => addresses.push(address) > 0,
			},
		);
		stops.push(
			() => edge.stop(),
			() => manager.stop(),
			() => imap.stop(true),
			() => mailApps.stop(),
			() => relay.stop(),
		);
		mailApps.usePorts({ imap: imap.port });
		await mailApps.apply({ mailAppHost: "imap.example.com", automaticCertificate: true, mailAppsThroughEdges: true });
		await until(() => edge.linked);
		await Bun.sleep(50);

		let greeting = "";
		const client = tlsConnect({ host: "127.0.0.1", port: relay.ports.imap!, servername: "imap.example.com", ca: material.cert });
		client.on("error", () => undefined);
		client.on("data", (chunk: Buffer) => (greeting += chunk.toString()));
		await until(() => greeting.includes("* OK"));
		expect(client.authorized).toBe(true);
		client.write("a LOGIN nobody@example.com wrong\r\n");
		await until(() => greeting.includes("a NO"));
		client.destroy();

		await mailApps.apply({ mailAppHost: "imap.example.com", automaticCertificate: true });
		await Bun.sleep(50);
		let refused = false;
		const late = tlsConnect({ host: "127.0.0.1", port: relay.ports.imap!, servername: "imap.example.com", ca: material.cert });
		late.on("error", () => undefined);
		late.on("close", () => (refused = true));
		await until(() => refused);
	});

	test("announces the mail app host name and answers certificate checks", async () => {
		const settings = new ServerSettingsRepository(database, { senderIcons: true });
		const mailApps = new MailApps({
			defaultHost: "mail.example.com",
			directoryUrl: "http://127.0.0.1:1/directory",
			store: new CertificateRepository(database, cipher),
			edges: { setMailAppPorts: () => undefined, publishChallenge: async () => undefined },
		});
		stops.push(() => mailApps.stop());
		const app = createServerApp(
			{ allowedOrigins: [], smtpHostname: "mail.example.com", imapEnabled: true, imapPublicPort: 993 },
			{ accounts: new AccountRepository(database), sessions: new SessionRepository(database), appPasswords: new AppPasswordRepository(database), mailApps },
		);
		await mailApps.apply(await settings.update({ ...defaults, mailAppHost: "imap.example.com" }));
		const capabilities = (await (await app.handle(new Request("http://localhost/api/v1/capabilities"))).json()) as { mailAppImap: { host: string } };
		expect(capabilities.mailAppImap.host).toBe("imap.example.com");
		expect((await app.handle(new Request("http://localhost/.well-known/acme-challenge/unknown"))).status).toBe(404);
	});

	test("refuses unusable mail app settings", async () => {
		const settings = new ServerSettingsRepository(database);

		for (const wrong of [
			{ mailAppHost: "localhost" },
			{ mailAppHost: "https://imap.example.com" },
			{ mailAppHost: "192.0.2.1" },
			{ certificateEmail: "nobody" },
			{ automaticCertificate: "yes" },
			{ senderIcons: 1 },
		]) {
			await expect(settings.update({ ...defaults, ...wrong })).rejects.toThrow("invalid");
		}

		await settings.update({ ...defaults, mailAppHost: "", certificateEmail: "", senderIcons: false });
		expect((await settings.get(defaults)).senderIcons).toBe(false);
	});
});
