import { afterEach, describe, expect, test } from "bun:test";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import type { InboundHandler } from "@rabbitmail/smtp";
import {
	EdgeLinkClient,
	EdgeLinkServer,
	newPairingCode,
	pairingDigest,
	parseEdgeFrame,
	parseHomeFrame,
	startMailAppRelay,
	type MailAppRelay,
	type MailAppService,
} from "../src/index.ts";

const MEGABYTE = 1024 * 1024;
const id = "0123456789abcdef0123456789abcdef";

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (!check()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out");
		}

		await Bun.sleep(5);
	}
}

async function localServer(handler: (socket: Socket) => void): Promise<{ port: number; stop: () => void }> {
	const server = createServer((socket) => {
		socket.on("error", () => undefined);
		handler(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { port: (server.address() as AddressInfo).port, stop: () => server.close() };
}

describe("mail app relay", () => {
	const cleanup: Array<() => void> = [];

	afterEach(() => {
		for (const step of cleanup.splice(0).reverse()) {
			step();
		}
	});

	async function setup(
		ports: () => Partial<Record<MailAppService, number>> | null,
		options: { inbound?: InboundHandler; maxConnectionsPerIp?: number; maxMessageBytes?: number } = {},
	): Promise<{ edge: EdgeLinkServer; home: EdgeLinkClient; relay: MailAppRelay }> {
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
		const home = new EdgeLinkClient({
			url: `ws://127.0.0.1:${edge.port}`,
			pairingCode: code,
			serverName: "mail.example.com",
			maxMessageBytes: () => options.maxMessageBytes ?? MEGABYTE,
			maxRecipients: 10,
			inbound: options.inbound ?? { acceptsRecipient: async () => "reject", receive: async () => ({ code: 550, text: "No" }) },
			mailAppPorts: ports,
		}).start();
		const relay = await startMailAppRelay(edge, {
			hostname: "127.0.0.1",
			ports: { imap: 0, submissions: 0 },
			...(options.maxConnectionsPerIp && { maxConnectionsPerIp: options.maxConnectionsPerIp }),
		});
		cleanup.push(
			() => edge.stop(),
			() => home.stop(),
			() => relay.stop(),
		);
		await until(() => home.status.state === "online");
		await Bun.sleep(20);
		return { edge, home, relay };
	}

	test("passes bytes both ways and tells the home server the address of the mail app", async () => {
		let received = "";
		const server = await localServer((socket) => {
			socket.on("data", (chunk) => {
				received += chunk.toString("latin1");

				if (received.includes("hello")) {
					socket.end("welcome");
				}
			});
		});
		cleanup.push(server.stop);
		const { edge, home, relay } = await setup(() => ({ imap: server.port }));
		let answer = "";
		let closed = false;
		const client = createConnection({ host: "127.0.0.1", port: relay.ports.imap! });
		client.on("data", (chunk) => (answer += chunk.toString()));
		client.on("close", () => (closed = true));
		client.write("hello");
		await until(() => closed);

		expect(received).toBe(`PROXY TCP4 127.0.0.1 127.0.0.1 1 ${server.port}\r\nhello`);
		expect(answer).toBe("welcome");
		await until(() => edge.mailAppConnections === 0 && home.status.mailAppConnections === 0);
	});

	test("moves large mailboxes intact to a slow mail app without piling them up", async () => {
		const payload = Buffer.alloc(24 * MEGABYTE);

		for (let index = 0; index < payload.length; index += 4) {
			payload.writeUInt32LE((index * 2654435761) >>> 0, index);
		}

		let sent = 0;
		const server = await localServer((socket) => {
			socket.once("data", () => {
				const push = () => {
					while (sent < payload.length) {
						const part = payload.subarray(sent, sent + 65_536);
						sent += part.length;

						if (!socket.write(part)) {
							socket.once("drain", push);
							return;
						}
					}

					socket.end();
				};
				push();
			});
		});
		cleanup.push(server.stop);
		const { relay } = await setup(() => ({ imap: server.port }));
		const hash = new Bun.CryptoHasher("sha256");
		let size = 0;
		let closed = false;
		const client = createConnection({ host: "127.0.0.1", port: relay.ports.imap! });
		client.on("data", (chunk) => {
			hash.update(chunk);
			size += chunk.length;
		});
		client.on("close", () => (closed = true));
		client.write("go");
		await until(() => size > 0);
		client.pause();
		await Bun.sleep(400);
		expect(sent).toBeLessThan(20 * MEGABYTE);
		client.resume();
		await until(() => closed);

		expect(size).toBe(payload.length);
		expect(hash.digest("hex")).toBe(new Bun.CryptoHasher("sha256").update(payload).digest("hex"));
	});

	test("carries large uploads intact", async () => {
		const payload = crypto.getRandomValues(new Uint8Array(65_536));
		const rounds = 128;
		const hash = new Bun.CryptoHasher("sha256");
		let size = 0;
		let header = true;
		const server = await localServer((socket) => {
			socket.on("data", (chunk: Buffer) => {
				const data = header ? chunk.subarray(chunk.indexOf("\r\n") + 2) : chunk;
				header = false;
				hash.update(data);
				size += data.length;

				if (size === payload.length * rounds) {
					socket.end("done");
				}
			});
		});
		cleanup.push(server.stop);
		const { relay } = await setup(() => ({ submissions: server.port }));
		const expected = new Bun.CryptoHasher("sha256");
		let closed = false;
		const client = createConnection({ host: "127.0.0.1", port: relay.ports.submissions! });
		client.on("close", () => (closed = true));
		client.resume();

		for (let round = 0; round < rounds; round += 1) {
			expected.update(payload);
			client.write(payload);
		}

		await until(() => closed);
		expect(size).toBe(payload.length * rounds);
		expect(hash.digest("hex")).toBe(expected.digest("hex"));
	});

	test("refuses mail apps while the home server does not want them", async () => {
		const server = await localServer(() => undefined);
		cleanup.push(server.stop);
		let ports: { imap: number } | null = null;
		const { home, relay } = await setup(() => ports, { maxConnectionsPerIp: 2 });
		const connect = () => {
			const client = { closed: false, socket: createConnection({ host: "127.0.0.1", port: relay.ports.imap! }) };
			client.socket.on("error", () => undefined);
			client.socket.on("close", () => (client.closed = true));
			client.socket.resume();
			return client;
		};
		const refused = connect();
		await until(() => refused.closed);

		ports = { imap: server.port };
		home.refreshRelay();
		await Bun.sleep(20);
		const open = [connect(), connect()];
		await until(() => home.status.mailAppConnections === 2);
		const tooMany = connect();
		await until(() => tooMany.closed);
		expect(open.some((client) => client.closed)).toBe(false);

		ports = null;
		home.refreshRelay();
		await until(() => open.every((client) => client.closed));
		expect(home.status.state).toBe("online");
	});

	test("answers certificate checks for the home server", async () => {
		const { edge, home } = await setup(() => null);
		const answer = `token-1.${"A".repeat(43)}`;
		expect(await home.setChallenge("token-1", answer)).toBe(true);
		expect(edge.challengeResponse("token-1")).toBe(answer);
		expect(edge.challengeResponse("token-2")).toBeNull();
		expect(await home.setChallenge("token-1", null)).toBe(true);
		expect(edge.challengeResponse("token-1")).toBeNull();
	});

	test("passes messages larger than the default socket buffer", async () => {
		let bytes = 0;
		const { edge } = await setup(() => null, {
			maxMessageBytes: 64 * MEGABYTE,
			inbound: {
				acceptsRecipient: async () => "accept",
				receive: async (_envelope, raw) => {
					bytes = raw.byteLength;
					return { code: 250, text: "Stored" };
				},
			},
		});
		const envelope = { sender: "a@example.org", recipients: ["b@example.com"], remoteAddress: "192.0.2.1", helo: "example.org", secure: true };
		expect((await edge.receive(envelope, new Uint8Array(40 * MEGABYTE))).code).toBe(250);
		expect(bytes).toBe(40 * MEGABYTE);
	});

	test("accepts only well formed relay frames", () => {
		const edge = (frame: unknown) => parseEdgeFrame(JSON.stringify(frame), 10);
		const home = (frame: unknown) => parseHomeFrame(JSON.stringify(frame));
		expect(edge({ t: "stream-open", id, service: "imap", address: "2001:db8::1" })).not.toBeNull();
		expect(edge({ t: "stream-open", id, service: "imap", address: "192.0.2.1\r\nPROXY" })).toBeNull();
		expect(edge({ t: "stream-open", id, service: "ssh", address: "192.0.2.1" })).toBeNull();
		expect(edge({ t: "stream-credit", id, bytes: -1 })).toBeNull();
		expect(home({ t: "stream-credit", id, bytes: 1024 ** 3 })).toBeNull();
		expect(home({ t: "challenge", token: "../x", answer: null })).toBeNull();
		expect(home({ t: "challenge", token: "x", answer: "<html>" })).toBeNull();
		expect(home({ t: "relay", enabled: "yes" })).toBeNull();
	});
});
