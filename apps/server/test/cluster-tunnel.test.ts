import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import { MeshTunnel, type TunnelRequest, type TunnelTransport } from "../src/cluster/tunnel.ts";

type Handler = (from: string, body: Uint8Array) => Uint8Array | void | Promise<Uint8Array | void>;

class Wire {
	readonly #handlers = new Map<string, Map<string, Handler>>();
	down = false;

	transport(id: string): TunnelTransport {
		const handlers = new Map<string, Handler>();
		this.#handlers.set(id, handlers);
		return {
			handle: (name, handler) => void handlers.set(name, handler),
			request: async (to, name, body) => {
				await Bun.sleep(0);
				const handler = this.#handlers.get(to)?.get(name);
				if (this.down || !handler) throw new Error("unreachable");
				return (await handler(id, new Uint8Array(body ?? new Uint8Array(0)))) ?? new Uint8Array(0);
			},
		};
	}
}

const servers: Server[] = [];
const sockets: Socket[] = [];
const tunnels: MeshTunnel[] = [];

afterEach(async () => {
	for (const tunnel of tunnels.splice(0)) tunnel.stop();
	for (const socket of sockets.splice(0)) socket.destroy();
	await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

function listen(onConnection: (socket: Socket) => void): Promise<{ server: Server; port: number }> {
	return new Promise((resolve) => {
		const server = createServer({ allowHalfOpen: true }, (socket) => {
			sockets.push(socket);
			socket.on("error", () => undefined);
			onConnection(socket);
		});
		servers.push(server);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
	});
}

async function pair(
	target: number,
	options: { preface?: Uint8Array; refuse?: boolean; idleProbeMs?: number; connected?: () => boolean } = {},
): Promise<{ wire: Wire; entry: MeshTunnel; exit: MeshTunnel; requests: TunnelRequest[]; open: (request?: TunnelRequest) => Promise<Socket> }> {
	const wire = new Wire();
	const requests: TunnelRequest[] = [];
	const entry = new MeshTunnel({
		mesh: wire.transport("follower"),
		accept: () => {
			throw new Error("not here");
		},
		...(options.idleProbeMs !== undefined && { idleProbeMs: options.idleProbeMs }),
		...(options.connected && { connected: options.connected }),
	});
	const exit = new MeshTunnel({
		mesh: wire.transport("leader"),
		accept: (_from, request) => {
			requests.push(request);
			if (options.refuse) throw new Error("refused");
			return { target: { port: target }, ...(options.preface && { preface: options.preface }) };
		},
	});
	tunnels.push(entry, exit);
	const pending: TunnelRequest[] = [];
	const front = await listen((socket) => {
		socket.pause();
		void entry.connect("leader", pending.shift() ?? { service: "smtp", address: null }, socket).catch(() => socket.destroy());
	});
	const open = (request: TunnelRequest = { service: "smtp", address: "203.0.113.9" }): Promise<Socket> =>
		new Promise((resolve, reject) => {
			pending.push(request);
			const socket = connect({ port: front.port, host: "127.0.0.1", allowHalfOpen: true });
			sockets.push(socket);
			socket.once("connect", () => resolve(socket));
			socket.once("error", reject);
		});
	return { wire, entry, exit, requests, open };
}

function collect(socket: Socket): Promise<Buffer> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => void chunks.push(chunk));
		socket.on("end", () => resolve(Buffer.concat(chunks)));
		socket.on("close", () => resolve(Buffer.concat(chunks)));
	});
}

function gone(socket: Socket): Promise<void> {
	return new Promise((resolve) => {
		socket.once("end", () => resolve());
		socket.once("close", () => resolve());
		socket.resume();
	});
}

async function until(check: () => boolean, what: string, timeout = 5000): Promise<void> {
	const deadline = Date.now() + timeout;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}

const digest = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

describe("the tunnel between cluster servers", () => {
	test("carries bytes both ways and tells the far side who connected", async () => {
		const echo = await listen((socket) => socket.pipe(socket));
		const { open, requests, entry, exit } = await pair(echo.port);
		const socket = await open({ service: "imap", address: "2001:db8::7" });
		const received = collect(socket);
		const payload = randomBytes(5 * 1024 * 1024);
		socket.write(payload.subarray(0, 100));
		socket.write(payload.subarray(100));
		socket.end();
		const answer = await received;

		expect(answer.byteLength).toBe(payload.byteLength);
		expect(digest(answer)).toBe(digest(payload));
		expect(requests).toEqual([{ service: "imap", address: "2001:db8::7" }]);
		await until(() => entry.streams === 0 && exit.streams === 0, "both ends to forget the stream");
	}, 20_000);

	test("sends the preface before anything the client wrote", async () => {
		let seen = "";
		const target = await listen((socket) => {
			socket.on("data", (chunk: Buffer) => {
				seen += chunk.toString("latin1");
			});
			socket.on("end", () => socket.end("done"));
		});
		const { open } = await pair(target.port, { preface: new TextEncoder().encode("PROXY TCP4 203.0.113.9 127.0.0.1 1 25\r\n") });
		const socket = await open();
		const received = collect(socket);
		socket.end("EHLO client.example\r\n");

		expect((await received).toString()).toBe("done");
		expect(seen).toBe("PROXY TCP4 203.0.113.9 127.0.0.1 1 25\r\nEHLO client.example\r\n");
	});

	test("lets the service speak first and keeps a half closed connection open for the answer", async () => {
		const target = await listen((socket) => {
			socket.write("220 ready\r\n");
			socket.on("end", () => setTimeout(() => socket.end("221 bye\r\n"), 50));
			socket.resume();
		});
		const { open } = await pair(target.port);
		const socket = await open();
		const received = collect(socket);
		await Bun.sleep(50);
		socket.end();

		expect((await received).toString()).toBe("220 ready\r\n221 bye\r\n");
	});

	test("a refusal on the far side leaves the connection to the caller", async () => {
		const target = await listen(() => undefined);
		const { open, entry, exit, requests } = await pair(target.port, { refuse: true });
		const socket = await open();
		await gone(socket);

		expect(requests.length).toBe(1);
		expect(entry.streams).toBe(0);
		expect(exit.streams).toBe(0);
	});

	test("a refused attempt leaves nothing behind on a connection that is tried again", async () => {
		const target = await listen(() => undefined);
		const { entry } = await pair(target.port, { refuse: true });
		const accepted = Promise.withResolvers<Socket>();
		const front = await listen((socket) => accepted.resolve(socket));
		const client = connect({ port: front.port, host: "127.0.0.1" });
		sockets.push(client);
		const socket = await accepted.promise;
		const kept = (): number => socket.listenerCount("error") + socket.listenerCount("close") + socket.listenerCount("data") + socket.listenerCount("end");
		socket.on("error", () => socket.destroy());
		const before = kept();

		for (let attempt = 0; attempt < 20; attempt += 1) {
			await expect(entry.connect("leader", { service: "smtp", address: null }, socket)).rejects.toThrow();
		}

		expect(kept()).toBe(before);
		expect(entry.streams).toBe(0);
		socket.destroy();
		front.server.close();
	});

	test("an end on one side reaches the other, and the stream is forgotten once both ended", async () => {
		const accepted: Socket[] = [];
		const target = await listen((socket) => void accepted.push(socket));
		const { open, entry, exit } = await pair(target.port);
		const first = await open();
		first.write("hello");
		await until(() => accepted.length === 1 && exit.streams === 1, "the far side to connect");
		const farClosed = gone(accepted[0]!);
		first.end();
		await farClosed;
		expect(exit.streams).toBe(1);
		accepted[0]!.end();

		const second = await open();
		second.write("hello");
		await until(() => accepted.length === 2, "the second connection");
		const nearClosed = gone(second);
		accepted[1]!.end();
		await nearClosed;
		second.end();
		await until(() => entry.streams === 0 && exit.streams === 0, "both ends to forget the streams");
	});

	test("drops the streams of a server that is gone", async () => {
		const target = await listen((socket) => void socket.resume());
		let connected = true;
		const { open, entry, wire } = await pair(target.port, { idleProbeMs: 1000, connected: () => connected });
		const socket = await open();
		socket.write("hello");
		await until(() => entry.streams === 1, "the stream");
		const closed = gone(socket);
		wire.down = true;
		connected = false;
		await closed;

		expect(entry.streams).toBe(0);
	}, 10_000);
});
