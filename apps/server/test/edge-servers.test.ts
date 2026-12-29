import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EdgeLinkServer, EdgeQueue, newPairingCode, pairingDigest } from "@rabbitmail/edge-link";
import { onMailLog, setMailLogSink, startSmtpListener, type InboundEnvelope, type OutboundRecipientResult, type OutboundTransport } from "@rabbitmail/smtp";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { EdgeRepository } from "../src/database/edge-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { EdgeRoutedTransport } from "../src/mail/edge-routed-transport.ts";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import { EdgeManager } from "../src/services/edge-manager.ts";
import type { InboundDeliveryResult, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

setMailLogSink(null);

const origin = "https://admin.example.com";

class Mailbox implements InboundMailDelivery {
	received: InboundEnvelope[] = [];

	async acceptsRecipient(email: string): Promise<boolean> {
		return email === "info@example.com";
	}

	async deliver(envelope: InboundEnvelope): Promise<InboundDeliveryResult> {
		this.received.push(envelope);
		return { id: "stored-1", recipients: envelope.recipients.map((email) => ({ email, delivered: true })) };
	}
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (!(await check())) {
		if (Date.now() > deadline) {
			throw new Error("Timed out");
		}

		await Bun.sleep(10);
	}
}

async function send(port: number, recipient: string): Promise<string> {
	let output = "";
	const socket = await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			data(_socket, data) {
				output += data.toString();
			},
		},
	});

	for (const line of ["EHLO sender.example.org", "MAIL FROM:<alice@example.org>", `RCPT TO:<${recipient}>`, "DATA", "Subject: Hi\r\n\r\nHello\r\n.", "QUIT"]) {
		socket.write(`${line}\r\n`);
		await Bun.sleep(30);
	}

	await until(() => output.includes("221 ") || output.includes("503 "));
	socket.end();
	return output;
}

class RecordingTransport implements OutboundTransport {
	readonly name: string;
	recipients: string[] = [];
	encrypted: string[] = [];

	constructor(name: string) {
		this.name = name;
	}

	async deliver(
		_from: string,
		_domain: string,
		recipients: string[],
		_raw?: Uint8Array,
		options?: { requireTls?: boolean },
	): Promise<OutboundRecipientResult[]> {
		this.recipients.push(...recipients);

		if (options?.requireTls) {
			this.encrypted.push(...recipients);
		}

		return recipients.map((recipient) => ({ recipient, status: "delivered", detail: `250 Accepted by ${this.name}` }));
	}
}

describe("edge servers", () => {
	let database: SQL;
	let manager: EdgeManager;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let mailbox: Mailbox;
	const stops: Array<() => void> = [];

	const call = (method: string, path: string, body?: unknown) =>
		app.handle(
			new Request(`http://localhost/api/v1/admin/${path}`, {
				method,
				headers: {
					Origin: origin,
					Cookie: cookie,
					...(body !== undefined && { "Content-Type": "application/json" }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	async function startEdge(outbound?: OutboundTransport, queue?: EdgeQueue) {
		const code = newPairingCode();
		const digest = await pairingDigest(code);
		const edge = new EdgeLinkServer({
			hostname: "127.0.0.1",
			port: 0,
			edgeHostname: "mx1.example.net",
			version: "test",
			pairingDigest: () => digest,
			statsIntervalMs: 20,
			...(outbound && { outbound }),
			...(queue && { queue }),
		}).start();
		const listener = startSmtpListener(edge, {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mx1.example.net",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			onConnection: () => edge.countConnection(),
		});
		stops.push(
			() => listener.stop(true),
			() => edge.stop(),
		);
		return { code, edge, smtpPort: listener.port, address: `ws://127.0.0.1:${edge.port}` };
	}

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		const administrators = new AdministratorRepository(database);
		const sessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		cookie = `rabbitmail_admin_session=${(await sessions.create(bootstrap!.administrator.id)).token}`;
		mailbox = new Mailbox();
		const edges = new EdgeRepository(database, cipher);
		manager = new EdgeManager(edges, new LocalInbound(mailbox), {
			serverName: "home.example.com",
			maxMessageBytes: () => 1024 * 1024,
			maxRecipients: 10,
			flushIntervalMs: 20,
			addresses: async () => ["info@example.com"],
		});
		await manager.start();
		app = createServerApp(
			{ allowedOrigins: [origin], smtpHostname: "mail.example.com", smtpOutboundEnabled: true },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions: sessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, cipher),
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
				edges,
				edgeManager: manager,
			},
		);
	});

	afterEach(async () => {
		await manager.stop();

		for (const stop of stops.splice(0)) {
			stop();
		}

		await database.close({ timeout: 0 });
	});

	test("pairs an edge, relays its mail and reports its traffic", async () => {
		const { code, edge, smtpPort, address } = await startEdge();

		const wrong = await call("POST", "edges", { name: "", address, pairingCode: newPairingCode() });
		expect(wrong.status).toBe(422);
		expect(await wrong.json()).toEqual({ error: "The edge server did not accept this pairing code" });
		expect((await call("POST", "edges", { name: "", address, pairingCode: "nope" })).status).toBe(400);
		expect((await call("POST", "edges", { name: "", address: "ws://mx1.example.net", pairingCode: code })).status).toBe(400);

		const created = await call("POST", "edges", { name: "", address, pairingCode: code });
		expect(created.status).toBe(201);
		const { edge: added } = (await created.json()) as { edge: { id: string; name: string; hostname: string } };
		expect(added).toMatchObject({ name: "mx1.example.net", hostname: "mx1.example.net" });
		expect((await call("POST", "edges", { name: "Again", address, pairingCode: code })).status).toBe(409);

		await until(() => edge.linked);
		const logged: Array<{ event: string; fields: Readonly<Record<string, unknown>> }> = [];
		const stopLogging = onMailLog((event, fields) => logged.push({ event, fields }));
		stops.push(stopLogging);
		expect(await send(smtpPort, "info@example.com")).toContain("250 2.0.0 Queued as stored-1");
		expect(await send(smtpPort, "nobody@example.com")).toContain("550 5.1.1");
		stopLogging();
		expect(logged.filter((entry) => entry.event === "smtp.recipient" && entry.fields.via === "edge:mx1.example.net").map((entry) => entry.fields.to)).toEqual([
			["nobody@example.com"],
		]);
		expect(mailbox.received).toHaveLength(1);
		expect(mailbox.received[0]).toMatchObject({ sender: "alice@example.org", helo: "sender.example.org" });

		await until(async () => {
			const list = (await (await call("GET", "edges")).json()) as {
				edges: Array<{ status: { state: string }; trafficThisMonth: { accepted: number; connections: number } }>;
			};
			return list.edges[0]?.status.state === "online" && list.edges[0].trafficThisMonth.accepted === 1 && list.edges[0].trafficThisMonth.connections === 2;
		});
		const listed = (await (await call("GET", "edges")).json()) as { edges: Array<{ lastConnectionAt: string | null }> };
		expect(Date.now() - Date.parse(listed.edges[0]!.lastConnectionAt ?? "")).toBeLessThan(60_000);

		const activity = (await (await call("GET", `edges/${added.id}/activity?days=7`)).json()) as {
			activity: Array<{ accepted: number; recipientsRefused: number }>;
		};
		expect(activity.activity).toHaveLength(7);
		expect(activity.activity.at(-1)).toMatchObject({ accepted: 1, recipientsRefused: 1 });

		const domain = (await (
			await call("POST", "domains", {
				name: "example.com",
				maxAccounts: 10,
				storageLimitBytes: 1024 ** 3,
				monthlySendLimit: 100,
			})
		).json()) as { domain: { dns: { nativeMailAvailable: boolean; records: Array<{ type: string; value: string }> } } };
		expect(domain.domain.dns.nativeMailAvailable).toBe(true);
		expect(domain.domain.dns.records.filter((record) => record.type === "MX").map((record) => record.value)).toEqual(["mx1.example.net"]);
		expect(domain.domain.dns.records.find((record) => record.value.startsWith("v=spf1"))?.value).toBe("v=spf1 mx a:mail.example.com -all");

		expect((await call("DELETE", `edges/${added.id}`)).status).toBe(204);
		await until(() => !edge.linked);
		expect(((await (await call("GET", "edges")).json()) as { edges: unknown[] }).edges).toHaveLength(0);
	});

	test("keeps the pairing code encrypted and reconnects after a restart", async () => {
		const { code, edge, address } = await startEdge();
		await call("POST", "edges", { name: "Frankfurt", address, pairingCode: code });
		await until(() => edge.linked);

		const stored = await database<Array<{ pairing_envelope: string }>>`SELECT pairing_envelope FROM rabbitmail_edges`;
		expect(stored[0]?.pairing_envelope).not.toContain(code);

		await manager.stop();
		await until(() => !edge.linked);
		await manager.start();
		await until(() => edge.linked);
	});

	test("sends outgoing mail through an online edge when the setting is on", async () => {
		const direct = new RecordingTransport("home");
		const remote = new RecordingTransport("edge");
		const transport = new EdgeRoutedTransport(direct, manager);
		const raw = new TextEncoder().encode("Subject: Hi\r\n\r\nHello\r\n");

		expect(await transport.deliver("a@example.com", "example.org", ["b@example.org"], raw)).toEqual([
			{ recipient: "b@example.org", status: "delivered", detail: "250 Accepted by home" },
		]);

		expect(await (await call("PUT", "edges/settings", { sendThroughEdges: "yes", holdMail: false })).status).toBe(400);
		const enabled = await call("PUT", "edges/settings", { sendThroughEdges: true, holdMail: false });
		expect(enabled.status).toBe(200);
		expect(await enabled.json()).toEqual({ settings: { outboundAvailable: true, sendThroughEdges: true, holdMail: false } });

		expect(await transport.deliver("a@example.com", "example.org", ["c@example.org"], raw)).toEqual([
			{ recipient: "c@example.org", status: "retry", detail: "No edge server is online to send through" },
		]);

		const { code, edge, address } = await startEdge(remote);
		const created = (await (await call("POST", "edges", { name: "", address, pairingCode: code })).json()) as {
			edge: { id: string };
		};
		await until(() => edge.linked && manager.status(created.edge.id).sendsMail);

		expect(await transport.deliver("a@example.com", "example.org", ["d@example.org"], raw)).toEqual([
			{ recipient: "d@example.org", status: "delivered", detail: "250 Accepted by edge (through mx1.example.net)" },
		]);
		expect(direct.recipients).toEqual(["b@example.org"]);
		expect(remote.recipients).toEqual(["d@example.org"]);

		const domain = (await (
			await call("POST", "domains", {
				name: "example.com",
				maxAccounts: 10,
				storageLimitBytes: 1024 ** 3,
				monthlySendLimit: 100,
			})
		).json()) as { domain: { dns: { records: Array<{ value: string }> } } };
		expect(domain.domain.dns.records.find((record) => record.value.startsWith("v=spf1"))?.value).toBe("v=spf1 mx -all");

		await until(async () => {
			const list = (await (await call("GET", "edges")).json()) as {
				edges: Array<{ trafficThisMonth: { sent: number } }>;
				settings: { sendThroughEdges: boolean };
			};
			return list.settings.sendThroughEdges && list.edges[0]?.trafficThisMonth.sent === 1;
		});

		await manager.stop();
		await manager.start();
		expect(manager.sendThroughEdges).toBe(true);
	});

	test("requires TLS on the edge as well and waits for edges that are too old", async () => {
		const direct = new RecordingTransport("home");
		const remote = new RecordingTransport("edge");
		const transport = new EdgeRoutedTransport(direct, manager);
		const raw = new TextEncoder().encode("Subject: Hi\r\n\r\nHello\r\n");

		await transport.deliver("a@example.com", "example.org", ["b@example.org"], raw, { requireTls: true });
		expect(direct.encrypted).toEqual(["b@example.org"]);

		expect((await call("PUT", "edges/settings", { sendThroughEdges: true, holdMail: false })).status).toBe(200);
		const old = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request, server) =>
				new URL(request.url).pathname === "/pair"
					? Response.json({ hostname: "old.example.net", version: "0.14.0", protocol: 2 })
					: server.upgrade(request)
						? undefined
						: new Response("Upgrade required", { status: 426 }),
			websocket: {
				message(socket, data) {
					const frame = JSON.parse(String(data)) as { t: string; at?: number };

					if (frame.t === "hello") {
						socket.send(
							JSON.stringify({
								t: "ready",
								protocol: 2,
								hostname: "old.example.net",
								version: "0.14.0",
								startedAt: new Date().toISOString(),
								outbound: true,
								mailApps: false,
								smtpTlsa: null,
								daneManaged: false,
								danePhase: "idle",
							}),
						);
					} else if (frame.t === "ping") {
						socket.send(JSON.stringify({ t: "pong", at: frame.at }));
					}
				},
			},
		});
		stops.push(() => void old.stop(true));
		const outdated = (await (await call("POST", "edges", { name: "", address: `ws://127.0.0.1:${old.port}`, pairingCode: newPairingCode() })).json()) as {
			edge: { id: string };
		};
		await until(() => manager.status(outdated.edge.id).sendsMail);

		expect(await transport.deliver("a@example.com", "example.org", ["c@example.org"], raw, { requireTls: true })).toEqual([
			{ recipient: "c@example.org", status: "retry", detail: "The edge servers have to be updated before they can send mail only over TLS" },
		]);

		const { code, edge, address } = await startEdge(remote);
		const created = (await (await call("POST", "edges", { name: "", address, pairingCode: code })).json()) as { edge: { id: string } };
		await until(() => edge.linked && manager.status(created.edge.id).sendsMail);

		expect(await transport.deliver("a@example.com", "example.org", ["d@example.org"], raw, { requireTls: true })).toEqual([
			{ recipient: "d@example.org", status: "delivered", detail: "250 Accepted by edge (through mx1.example.net)" },
		]);
		expect(remote.encrypted).toEqual(["d@example.org"]);
	});

	test("lets edges hold sealed mail while this server is away", async () => {
		expect(await new HostedMailboxRepository(database).deliverableAddresses()).toEqual([]);
		const directory = await mkdtemp(join(tmpdir(), "edge-held-"));
		stops.push(() => void rm(directory, { recursive: true, force: true }));
		const queue = await new EdgeQueue(directory, 1024 * 1024).load();
		const { code, edge, smtpPort, address } = await startEdge(undefined, queue);
		await call("POST", "edges", { name: "", address, pairingCode: code });
		await until(() => edge.linked);
		expect(queue.active).toBe(false);

		const enabled = await call("PUT", "edges/settings", { sendThroughEdges: false, holdMail: true });
		expect(await enabled.json()).toEqual({ settings: { outboundAvailable: true, sendThroughEdges: false, holdMail: true } });
		await until(() => queue.active);

		const stored = await database<Array<{ settings_json: string }>>`
      SELECT settings_json FROM rabbitmail_server_settings WHERE id = 'edge-holding-key'
    `;
		expect(Object.keys(JSON.parse(stored[0]!.settings_json)).sort()).toEqual(["privateEnvelope", "publicKey"]);

		await manager.stop();
		await until(() => !edge.linked);
		expect(await send(smtpPort, "nobody@example.com")).toContain("451 4.4.1");
		expect(await send(smtpPort, "info@example.com")).toContain("250 2.0.0 Held for delivery");
		expect(queue.count).toBe(1);
		expect(mailbox.received).toHaveLength(0);

		await manager.start();
		await until(() => queue.count === 0);
		expect(mailbox.received).toHaveLength(1);
		expect(mailbox.received[0]).toMatchObject({ sender: "alice@example.org", recipients: ["info@example.com"] });

		await until(async () => {
			const list = (await (await call("GET", "edges")).json()) as {
				edges: Array<{ trafficThisMonth: { held: number; accepted: number } }>;
			};
			return list.edges[0]?.trafficThisMonth.held === 1 && list.edges[0].trafficThisMonth.accepted === 1;
		});

		await call("PUT", "edges/settings", { sendThroughEdges: false, holdMail: false });
		await until(() => !queue.active);
	});
});
