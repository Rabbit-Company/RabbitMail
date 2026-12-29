import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSealingKeyPair } from "@rabbitmail/vault";
import {
	setMailLogSink,
	smtpTlsaDigest,
	startSmtpListener,
	type InboundEnvelope,
	type InboundHandler,
	type OutboundRecipientResult,
	type OutboundTransport,
	type RecipientDecision,
	type SmtpReply,
} from "@rabbitmail/smtp";
import {
	addressDigest,
	deniedAddress,
	EDGE_PROTOCOL_VERSION,
	EdgeLinkClient,
	EdgeLinkServer,
	EdgeOfflineError,
	EdgeProbeError,
	EdgeQueue,
	edgeLinkUrl,
	newPairingCode,
	pairingDigest,
	parseEdgeFrame,
	parseHomeFrame,
	probeEdge,
	type EdgeEvent,
	type EdgeHolding,
	type EdgeStatus,
} from "../src/index.ts";

setMailLogSink(null);

const fixtures = join(import.meta.dir, "fixtures");
const MESSAGE = "Subject: Hello\r\n\r\nSent through the edge\r\n";

class HomeInbound implements InboundHandler {
	received: Array<{ envelope: InboundEnvelope; raw: string }> = [];
	reply: SmtpReply = { code: 250, text: "2.0.0 Queued as home-1" };
	hold: Promise<void> | null = null;

	async acceptsRecipient(email: string): Promise<RecipientDecision> {
		return email.endsWith("@example.com") ? "accept" : "reject";
	}

	async receive(envelope: InboundEnvelope, raw: Uint8Array): Promise<SmtpReply> {
		await this.hold;
		this.received.push({ envelope, raw: new TextDecoder().decode(raw) });
		return this.reply;
	}
}

class RecordingTransport implements OutboundTransport {
	deliveries: Array<{ from: string; domain: string; recipients: string[]; raw: string; requireTls: boolean }> = [];
	hold: Promise<void> | null = null;

	async deliver(from: string, domain: string, recipients: string[], raw: Uint8Array, options?: { requireTls?: boolean }): Promise<OutboundRecipientResult[]> {
		await this.hold;
		this.deliveries.push({ from, domain, recipients, raw: new TextDecoder().decode(raw), requireTls: options?.requireTls === true });
		return recipients.map((recipient) =>
			recipient.startsWith("gone@")
				? { recipient, status: "failed", detail: "550 5.1.1 No such user\r\nInjected: header" }
				: { recipient, status: "delivered", detail: "250 2.0.0 Accepted" },
		);
	}
}

async function smtp(port: number, lines: string[]): Promise<string[]> {
	const replies: string[] = [];
	let buffer = "";
	let waiting: (() => void) | null = null;
	const socket = await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			data(_socket, data) {
				buffer += data.toString();
				let index = buffer.indexOf("\r\n");

				while (index >= 0) {
					const line = buffer.slice(0, index);
					buffer = buffer.slice(index + 2);

					if (/^\d{3} /u.test(line)) {
						replies.push(line);
						waiting?.();
					}

					index = buffer.indexOf("\r\n");
				}
			},
		},
	});
	const next = (count: number) =>
		new Promise<void>((resolve) => {
			const check = () => (replies.length >= count ? resolve() : (waiting = check));
			check();
		});

	await next(1);

	for (const line of lines) {
		const before = replies.length;
		socket.write(`${line}\r\n`);

		if (line !== "DATA" || replies.length === before) {
			await next(before + 1);
		}
	}

	socket.end();
	return replies;
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (!check()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out");
		}

		await Bun.sleep(10);
	}
}

describe("edge link", () => {
	const cleanup: Array<() => void> = [];

	afterEach(() => {
		for (const step of cleanup.splice(0).reverse()) {
			step();
		}
	});

	async function setup(
		options: {
			tls?: boolean;
			daneManaged?: boolean;
			statsIntervalMs?: number;
			outbound?: OutboundTransport;
			queue?: EdgeQueue;
			holding?: () => EdgeHolding | null;
		} = {},
	) {
		const code = newPairingCode();
		const digest = await pairingDigest(code);
		const tls = options.tls
			? {
					cert: await Bun.file(join(fixtures, "edge-test-cert.pem")).text(),
					key: await Bun.file(join(fixtures, "edge-test-key.pem")).text(),
				}
			: undefined;
		const edge = new EdgeLinkServer({
			hostname: "127.0.0.1",
			port: 0,
			edgeHostname: "mx1.example.net",
			version: "test",
			pairingDigest: () => digest,
			recipientTimeoutMs: 2000,
			messageTimeoutMs: 2000,
			statsIntervalMs: options.statsIntervalMs ?? 50,
			...(options.outbound && { outbound: options.outbound }),
			...(options.queue && { queue: options.queue, drainRetryMs: 100 }),
			...(tls && { tls }),
			...(options.daneManaged && { daneManaged: true }),
		}).start();
		cleanup.push(() => edge.stop());
		const listener = startSmtpListener(
			{
				acceptsRecipient: (email) => edge.acceptsRecipient(email),
				receive: (envelope, raw) => edge.receive(envelope, raw),
			},
			{
				hostname: "127.0.0.1",
				port: 0,
				serverName: "mx1.example.net",
				maxMessageBytes: 1024 * 1024,
				maxRecipients: 10,
				onConnection: () => edge.countConnection(),
			},
		);
		cleanup.push(() => listener.stop(true));
		const home = new HomeInbound();
		const events: EdgeEvent[] = [];
		const statuses: EdgeStatus[] = [];
		const address = `${tls ? "wss" : "ws"}://127.0.0.1:${edge.port}`;
		const connect = (pairingCode = code) => {
			const client = new EdgeLinkClient({
				url: address,
				pairingCode,
				serverName: "home.example.com",
				maxMessageBytes: () => 512 * 1024,
				maxRecipients: 10,
				inbound: home,
				onEvent: (event) => events.push(event),
				onStatus: (status) => statuses.push(status),
				pingIntervalMs: 100,
				retryDelaysMs: [20],
				...(options.holding && { holding: options.holding }),
				...(tls && { tls: { ca: tls.cert } }),
			}).start();
			cleanup.push(() => client.stop());
			return client;
		};

		return { code, edge, listener, home, events, statuses, address, connect, tls };
	}

	test("relays mail to the home server and returns its reply", async () => {
		const { edge, listener, home, events, connect } = await setup();
		const client = connect();
		await until(() => edge.linked && client.status.state === "online");
		expect(edge.maxMessageBytes).toBe(512 * 1024);
		expect(client.status.hostname).toBe("mx1.example.net");

		const replies = await smtp(listener.port, [
			"EHLO sender.example.org",
			"MAIL FROM:<alice@example.org>",
			"RCPT TO:<nobody@elsewhere.example>",
			"RCPT TO:<bob@example.com>",
			"DATA",
			`${MESSAGE}.`,
			"QUIT",
		]);

		expect(replies[3]).toStartWith("550 5.1.1");
		expect(replies[4]).toStartWith("250 2.1.5");
		expect(replies[6]).toBe("250 2.0.0 Queued as home-1");
		expect(home.received).toHaveLength(1);
		expect(home.received[0]?.envelope).toEqual({
			sender: "alice@example.org",
			recipients: ["bob@example.com"],
			remoteAddress: "127.0.0.1",
			helo: "sender.example.org",
			secure: false,
		});
		expect(home.received[0]?.raw).toBe(MESSAGE);
		expect(events).toContainEqual({ kind: "recipient", accepted: false });
		expect(events).toContainEqual({ kind: "message", code: 250, bytes: MESSAGE.length, held: false });
		await until(() => events.some((event) => event.kind === "counters"));
		await until(() => client.status.latencyMs !== null);
	});

	test("carries large messages in chunks and passes rejections through", async () => {
		const { edge, listener, home, connect } = await setup();
		connect();
		await until(() => edge.linked);
		const body = `${"x".repeat(990)}\r\n`.repeat(400);
		home.reply = { code: 550, text: "5.7.1 Spam\r\nInjected: header" };

		const replies = await smtp(listener.port, ["EHLO sender.example.org", "MAIL FROM:<>", "RCPT TO:<bob@example.com>", "DATA", `Subject: Big\r\n\r\n${body}.`]);

		expect(home.received[0]?.raw.length).toBe(`Subject: Big\r\n\r\n${body}`.length);
		expect(replies.at(-1)).toBe("550 5.7.1 Spam  Injected: header");
	});

	test("defers mail while the home server is away and counts it", async () => {
		const { edge, listener, events, connect } = await setup();
		const offline = await smtp(listener.port, ["EHLO sender.example.org", "MAIL FROM:<alice@example.org>", "RCPT TO:<bob@example.com>"]);

		expect(offline[3]).toStartWith("451 4.4.1");
		expect(edge.counters).toEqual({ connections: 1, deferredOffline: 1, held: 0 });

		connect();
		await until(() => events.some((event) => event.kind === "counters"));
		expect(events.find((event) => event.kind === "counters")).toEqual({
			kind: "counters",
			counters: { connections: 1, deferredOffline: 1, held: 0 },
		});
	});

	test("answers in-flight mail with a deferral when the link drops", async () => {
		const { edge, listener, home, connect } = await setup();
		const client = connect();
		await until(() => edge.linked);
		let release = () => undefined as void;
		home.hold = new Promise((resolve) => {
			release = resolve;
		});

		const pending = smtp(listener.port, ["EHLO sender.example.org", "MAIL FROM:<alice@example.org>", "RCPT TO:<bob@example.com>", "DATA", `${MESSAGE}.`]);
		await until(() => client.status.state === "online" && home.hold !== null);
		await Bun.sleep(50);
		client.stop();
		const replies = await pending;
		release();

		expect(replies.at(-1)).toStartWith("451 4.4.1");
	});

	test("refuses a wrong pairing code and reconnects after the edge restarts", async () => {
		const { edge, address, code, connect } = await setup();

		await expect(probeEdge(address, newPairingCode())).rejects.toThrow(EdgeProbeError);
		await expect(probeEdge(address, newPairingCode())).rejects.toThrow("did not accept this pairing code");
		expect(await probeEdge(address, code)).toEqual({ hostname: "mx1.example.net", version: "test", protocol: 2 });

		const stranger = connect(newPairingCode());
		await Bun.sleep(150);
		expect(stranger.status.state).not.toBe("online");
		expect(edge.linked).toBe(false);
		stranger.stop();

		const client = connect();
		await until(() => client.status.state === "online");
	});

	test("verifies the edge certificate over TLS", async () => {
		const { edge, listener, home, connect, address, code, tls } = await setup({ tls: true, daneManaged: true });
		expect(await probeEdge(address, code, { tls: { ca: tls!.cert } })).toMatchObject({ hostname: "mx1.example.net" });
		await expect(probeEdge(address, code)).rejects.toThrow("Could not reach");

		const client = connect();
		await until(() => edge.linked && client.status.state === "online");
		expect(client.status.smtpTlsa).toBe(smtpTlsaDigest(tls!.cert));
		expect(client.status.daneManaged).toBe(true);
		edge.updateDanePhase("waiting");
		await until(() => client.status.danePhase === "waiting");
		const replies = await smtp(listener.port, ["EHLO sender.example.org", "MAIL FROM:<alice@example.org>", "RCPT TO:<bob@example.com>", "DATA", `${MESSAGE}.`]);
		expect(replies.at(-1)).toBe("250 2.0.0 Queued as home-1");
		expect(home.received).toHaveLength(1);
	});

	test("sends mail for the home server and reports each recipient", async () => {
		const outbound = new RecordingTransport();
		const { edge, connect } = await setup({ outbound });
		const client = connect();
		await until(() => edge.linked && client.status.state === "online");
		expect(client.status.sendsMail).toBe(true);
		const body = `Subject: Out\r\n\r\n${`${"y".repeat(998)}\r\n`.repeat(600)}`;

		const results = await client.send("alice@example.com", "example.org", ["bob@example.org", "gone@example.org"], new TextEncoder().encode(body));

		expect(outbound.deliveries).toHaveLength(1);
		expect(outbound.deliveries[0]).toMatchObject({
			from: "alice@example.com",
			domain: "example.org",
			recipients: ["bob@example.org", "gone@example.org"],
		});
		expect(outbound.deliveries[0]?.raw).toBe(body);
		expect(results).toEqual([
			{ recipient: "bob@example.org", status: "delivered", detail: "250 2.0.0 Accepted" },
			{ recipient: "gone@example.org", status: "failed", detail: "550 5.1.1 No such user  Injected: header" },
		]);
		expect(client.sendsInFlight).toBe(0);
	});

	test("tells the edge when a delivery has to be encrypted", async () => {
		const outbound = new RecordingTransport();
		const { edge, connect } = await setup({ outbound });
		const client = connect();
		await until(() => edge.linked && client.status.state === "online");
		const raw = new TextEncoder().encode("Subject: Out\r\n\r\nhello\r\n");

		expect(client.canRequireTls).toBe(true);
		await client.send("alice@example.com", "example.org", ["bob@example.org"], raw);
		await client.send("alice@example.com", "example.org", ["bob@example.org"], raw, { requireTls: true });
		expect(outbound.deliveries.map((delivery) => delivery.requireTls)).toEqual([false, true]);
	});

	test("announces the TLS requirement only to a server that asks for it", async () => {
		const { code, edge, address } = await setup({ outbound: new RecordingTransport() });
		const ready = (features?: string) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const socket = new WebSocket(`${address}/link`, {
					headers: { Authorization: `Bearer ${code}`, ...(features !== undefined && { "RabbitMail-Link-Features": features }) },
				} as unknown as string[]);
				socket.addEventListener("open", () =>
					socket.send(JSON.stringify({ t: "hello", protocol: EDGE_PROTOCOL_VERSION, server: "home.example.com", maxMessageBytes: 1024 })),
				);
				socket.addEventListener("message", (event) => {
					const frame = JSON.parse(String(event.data)) as Record<string, unknown>;

					if (frame.t === "ready") {
						socket.close();
						resolve(frame);
					}
				});
				socket.addEventListener("error", () => reject(new Error("The link failed")));
			});

		const older = await ready();
		expect(Object.keys(older)).not.toContain("requireTls");
		expect(older.outbound).toBe(true);
		await until(() => !edge.linked);
		expect(Object.keys(await ready("something-else"))).not.toContain("requireTls");
		await until(() => !edge.linked);
		expect((await ready("something-else, Require-TLS")).requireTls).toBe(true);
	});

	test("knows that an edge from before the TLS requirement cannot enforce it", async () => {
		const old = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("Upgrade required", { status: 426 })),
			websocket: {
				message(socket, data) {
					const frame = JSON.parse(String(data)) as { t: string; at?: number };

					if (frame.t === "hello") {
						socket.send(
							JSON.stringify({
								t: "ready",
								protocol: EDGE_PROTOCOL_VERSION,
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
		cleanup.push(() => void old.stop(true));
		const client = new EdgeLinkClient({
			url: `ws://127.0.0.1:${old.port}`,
			pairingCode: newPairingCode(),
			serverName: "home.example.com",
			maxMessageBytes: () => 512 * 1024,
			maxRecipients: 10,
			inbound: new HomeInbound(),
			pingIntervalMs: 100,
			retryDelaysMs: [20],
		}).start();
		cleanup.push(() => client.stop());
		await until(() => client.status.state === "online");

		expect(client.status.sendsMail).toBe(true);
		expect(client.canRequireTls).toBe(false);
	});

	test("asks the home server to retry when an edge cannot send", async () => {
		const quiet = await setup();
		const client = quiet.connect();
		await until(() => client.status.state === "online");
		expect(client.status.sendsMail).toBe(false);
		await expect(client.send("a@example.com", "example.org", ["b@example.org"], new Uint8Array(4))).rejects.toThrow(EdgeOfflineError);

		const outbound = new RecordingTransport();
		let release = () => undefined as void;
		outbound.hold = new Promise((resolve) => {
			release = resolve;
		});
		const busy = await setup({ outbound });
		const sender = busy.connect();
		await until(() => sender.status.state === "online");
		const pending = sender.send("a@example.com", "example.org", ["b@example.org"], new TextEncoder().encode(MESSAGE));
		await until(() => sender.sendsInFlight === 1);
		await Bun.sleep(50);
		sender.stop();

		expect(await pending).toEqual([{ recipient: "b@example.org", status: "retry", detail: "The link to the edge server dropped during delivery" }]);
		release();
	});

	test("holds sealed mail for known addresses while the home server is away", async () => {
		const directory = await mkdtemp(join(tmpdir(), "edge-queue-"));
		cleanup.push(() => void rm(directory, { recursive: true, force: true }));
		const keys = await generateSealingKeyPair();
		let holdingOn = true;
		const holding = () => ({
			publicKey: holdingOn ? keys.publicKey : null,
			privateKey: keys.privateKey,
			addresses: async () => ["Bob@example.com"],
		});
		const queue = await new EdgeQueue(directory, 10 * 1024 * 1024).load();
		const { edge, listener, home, events, connect } = await setup({ queue, holding });
		const first = connect();
		await until(() => queue.active && queue.directoryVersion !== null);
		first.stop();
		await until(() => !edge.linked);

		const held = await smtp(listener.port, [
			"EHLO sender.example.org",
			"MAIL FROM:<alice@example.org>",
			"RCPT TO:<stranger@example.com>",
			"RCPT TO:<bob@example.com>",
			"DATA",
			`${MESSAGE}.`,
		]);

		expect(held[3]).toStartWith("451 4.4.1");
		expect(held[4]).toStartWith("250 2.1.5");
		expect(held.at(-1)).toStartWith("250 2.0.0 Held for delivery as ");
		expect(queue.count).toBe(1);
		const files = (await readdir(directory)).filter((name) => name.endsWith(".sealed"));
		const stored = await Bun.file(join(directory, files[0]!)).text();
		expect(stored).not.toContain("Sent through the edge");
		expect(stored).not.toContain("alice@example.org");

		await queue.flush();
		const reloaded = await new EdgeQueue(directory, 10 * 1024 * 1024).load();
		expect(reloaded.count).toBe(1);
		expect(reloaded.active).toBe(true);

		connect();
		await until(() => queue.count === 0);
		expect(home.received).toHaveLength(1);
		expect(home.received[0]?.envelope).toEqual({
			sender: "alice@example.org",
			recipients: ["bob@example.com"],
			remoteAddress: "127.0.0.1",
			helo: "sender.example.org",
			secure: false,
		});
		expect(home.received[0]?.raw).toBe(MESSAGE);
		expect(events).toContainEqual({ kind: "message", code: 250, bytes: MESSAGE.length, held: true });
		await until(() => events.some((event) => event.kind === "counters" && event.counters.held === 1));

		holdingOn = false;
		const client = connect();
		await until(() => client.status.state === "online");
		await until(() => !queue.active);
	});

	test("saves the holding state safely when updates overlap", async () => {
		const directory = await mkdtemp(join(tmpdir(), "edge-queue-"));
		cleanup.push(() => void rm(directory, { recursive: true, force: true }));
		const queue = await new EdgeQueue(directory, 1024).load();
		const directoryState = { version: "1".repeat(32), salt: "s".repeat(22), digests: ["d".repeat(22)] };

		await Promise.all([queue.setKey("a".repeat(40)), queue.setDirectory(directoryState)]);

		const reloaded = await new EdgeQueue(directory, 1024).load();
		expect(reloaded.active).toBe(true);
		expect(reloaded.directoryVersion).toBe("1".repeat(32));
	});

	test("knows catch-all domains by their wildcard digest", async () => {
		const directory = await mkdtemp(join(tmpdir(), "edge-queue-"));
		cleanup.push(() => void rm(directory, { recursive: true, force: true }));
		const queue = await new EdgeQueue(directory, 1024).load();
		const salt = "s".repeat(22);
		await queue.setDirectory({
			version: "2".repeat(32),
			salt,
			digests: [await addressDigest(salt, "info@example.com"), await addressDigest(salt, "*@catch.example")],
		});

		expect(await queue.knows("INFO@example.com")).toBe(true);
		expect(await queue.knows("other@example.com")).toBe(false);
		expect(await queue.knows("anyone@catch.example")).toBe(true);
		expect(await queue.knows("anyone@sub.catch.example")).toBe(false);
		expect(await queue.knows("info+shop@example.com")).toBe(true);
		expect(await queue.knows("other+shop@example.com")).toBe(false);
		expect(await queue.knows("+info@example.com")).toBe(false);
	});

	test("refuses addresses the home server denies even under a catch-all", async () => {
		const directory = await mkdtemp(join(tmpdir(), "edge-queue-"));
		cleanup.push(() => void rm(directory, { recursive: true, force: true }));
		const queue = await new EdgeQueue(directory, 1024).load();
		const salt = "s".repeat(22);
		await queue.setDirectory({
			version: "3".repeat(32),
			salt,
			digests: [await addressDigest(salt, "*@catch.example"), await addressDigest(salt, deniedAddress("old.shop@catch.example"))],
		});

		expect(await queue.knows("anyone@catch.example")).toBe(true);
		expect(await queue.knows("OLD.shop@catch.example")).toBe(false);
		expect(await queue.knows("old.shop+news@catch.example")).toBe(false);
	});

	test("keeps held mail until the home server takes it", async () => {
		const directory = await mkdtemp(join(tmpdir(), "edge-queue-"));
		cleanup.push(() => void rm(directory, { recursive: true, force: true }));
		const keys = await generateSealingKeyPair();
		const holding = () => ({ publicKey: keys.publicKey, privateKey: keys.privateKey, addresses: async () => ["bob@example.com"] });
		const queue = await new EdgeQueue(directory, 10 * 1024 * 1024).load();
		const { edge, listener, home, connect } = await setup({ queue, holding });
		const first = connect();
		await until(() => queue.active);
		first.stop();
		await until(() => !edge.linked);
		await smtp(listener.port, ["EHLO a.example", "MAIL FROM:<a@example.org>", "RCPT TO:<bob@example.com>", "DATA", `${MESSAGE}.`]);
		expect(queue.count).toBe(1);

		home.reply = { code: 451, text: "4.3.0 Busy" };
		connect();
		await until(() => home.received.length >= 1);
		await Bun.sleep(50);
		expect(queue.count).toBe(1);
		home.reply = { code: 250, text: "2.0.0 Stored" };
		await until(() => queue.count === 0);
	});

	test("only reaches edges over TLS unless they are on this machine", () => {
		expect(edgeLinkUrl("mx1.example.net").toString()).toBe("wss://mx1.example.net:8025/link");
		expect(edgeLinkUrl("https://mx1.example.net:9000").toString()).toBe("wss://mx1.example.net:9000/link");
		expect(edgeLinkUrl("ws://127.0.0.1:8025").toString()).toBe("ws://127.0.0.1:8025/link");
		expect(() => edgeLinkUrl("ws://mx1.example.net")).toThrow("over TLS");
		expect(() => edgeLinkUrl("ftp://mx1.example.net")).toThrow();
	});

	test("rejects malformed frames from an edge", () => {
		const id = "0".repeat(32);
		const ready = { t: "ready", protocol: 1, hostname: "mx.example.org", version: "test", startedAt: new Date().toISOString(), outbound: true, mailApps: true };
		expect(parseEdgeFrame(JSON.stringify({ ...ready, smtpTlsa: "a".repeat(64) }), 10)).not.toBeNull();
		expect(parseEdgeFrame(JSON.stringify({ ...ready, smtpTlsa: "bad" }), 10)).toBeNull();
		expect(parseEdgeFrame(JSON.stringify({ ...ready, smtpTlsa: null, daneManaged: false, danePhase: "idle", requireTls: true }), 10)).toMatchObject({
			requireTls: true,
		});
		expect(parseEdgeFrame(JSON.stringify({ ...ready, smtpTlsa: null, daneManaged: false, danePhase: "idle", requireTls: 1 }), 10)).toBeNull();
		expect(parseEdgeFrame(JSON.stringify({ ...ready, requireTls: true }), 10)).toBeNull();
		const envelope = { sender: "a@b.c", recipients: ["d@e.f"], remoteAddress: "192.0.2.1", helo: "x", secure: true };

		expect(parseEdgeFrame(JSON.stringify({ t: "message", id, envelope, size: 10 }), 10)).not.toBeNull();
		expect(parseEdgeFrame(JSON.stringify({ t: "message", id, envelope, size: 10, extra: 1 }), 10)).toBeNull();
		expect(parseEdgeFrame(JSON.stringify({ t: "message", id, envelope: { ...envelope, helo: "x\r\nInjected: y" }, size: 10 }), 10)).toBeNull();
		expect(parseEdgeFrame(JSON.stringify({ t: "message", id, envelope: { ...envelope, recipients: [] }, size: 10 }), 10)).toBeNull();
		expect(parseEdgeFrame(JSON.stringify({ t: "rcpt", id: "short", email: "a@b.c" }), 10)).toBeNull();
		expect(parseEdgeFrame("not json", 10)).toBeNull();
		expect(
			parseEdgeFrame(
				JSON.stringify({
					t: "send-result",
					id,
					results: [{ recipient: "b@example.org", status: "bounced", detail: "x" }],
				}),
				10,
			),
		).toBeNull();
	});

	test("validates address directory frames", () => {
		const directory = { t: "directory", version: "0".repeat(32), salt: "a".repeat(22), part: 0, parts: 1, digests: ["b".repeat(22)] };

		expect(parseHomeFrame(JSON.stringify(directory))).not.toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...directory, part: 1 }))).toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...directory, digests: ["bob@example.com"] }))).toBeNull();
		expect(parseHomeFrame(JSON.stringify({ t: "queue", key: null }))).not.toBeNull();
		expect(parseHomeFrame(JSON.stringify({ t: "queue", key: "not base64!" }))).toBeNull();
	});

	test("only lets the home server send to the domain it names", () => {
		const id = "0".repeat(32);
		const send = { t: "send", id, from: "a@example.com", domain: "example.org", recipients: ["b@example.org"], size: 10 };

		expect(parseHomeFrame(JSON.stringify(send))).not.toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...send, requireTls: true }))).toMatchObject({ requireTls: true });
		expect(parseHomeFrame(JSON.stringify({ ...send, requireTls: "yes" }))).toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...send, from: "" }))).not.toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...send, recipients: ["b@example.org", "c@elsewhere.net"] }))).toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...send, recipients: [] }))).toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...send, domain: "example.org\r\nRCPT" }))).toBeNull();
		expect(parseHomeFrame(JSON.stringify({ ...send, from: "a@example.com>\r\nRCPT TO:<x@y.z" }))).toBeNull();
	});
});
