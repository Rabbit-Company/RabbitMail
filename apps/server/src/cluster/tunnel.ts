import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import { ClusterError } from "@rabbit-company/cluster";

const OPEN = "rabbitmail:tunnel.open";
const DATA = "rabbitmail:tunnel.data";
const END = "rabbitmail:tunnel.end";
const CLOSE = "rabbitmail:tunnel.close";
const ID_BYTES = 16;
const CHUNK_BYTES = 64 * 1024;
const HIGH_WATER = 256 * 1024;
const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface TunnelTransport {
	handle(name: string, handler: (from: string, body: Uint8Array) => Uint8Array | void | Promise<Uint8Array | void>): void;
	request(to: string, name: string, body?: Uint8Array, options?: { timeout?: number }): Promise<Uint8Array>;
}

export type TunnelTarget = { port: number; host?: string } | { path: string };

export interface TunnelRequest {
	service: string;
	address: string | null;
}

export interface TunnelAccept {
	target: TunnelTarget;
	preface?: Uint8Array;
}

export interface MeshTunnelOptions {
	mesh: TunnelTransport;
	accept: (from: string, request: TunnelRequest) => TunnelAccept | Promise<TunnelAccept>;
	connected?: (member: string) => boolean;
	timeout?: number;
	idleProbeMs?: number;
}

interface Stream {
	id: string;
	key: Uint8Array;
	peer: string;
	socket: Socket;
	queue: Buffer[];
	queued: number;
	pumping: boolean;
	ready: boolean;
	localEnded: boolean;
	endSent: boolean;
	remoteEnded: boolean;
	closed: boolean;
	lastActivity: number;
	detach: () => void;
}

function frame(key: Uint8Array, chunk: Uint8Array): Uint8Array {
	const body = new Uint8Array(ID_BYTES + chunk.byteLength);
	body.set(key, 0);
	body.set(chunk, ID_BYTES);
	return body;
}

export function connectTarget(target: TunnelTarget, timeout: number): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket =
			"path" in target
				? connect({ path: target.path, allowHalfOpen: true })
				: connect({ port: target.port, host: target.host ?? "127.0.0.1", allowHalfOpen: true });
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new ClusterError("unreachable", "The service did not take the connection in time"));
		}, timeout);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.removeAllListeners("error");
			resolve(socket);
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(new ClusterError("unreachable", "The service refused the connection", { cause: error }));
		});
	});
}

export class MeshTunnel {
	readonly #mesh: TunnelTransport;
	readonly #accept: MeshTunnelOptions["accept"];
	readonly #connected: ((member: string) => boolean) | undefined;
	readonly #timeout: number;
	readonly #idleProbeMs: number;
	readonly #streams = new Map<string, Stream>();
	#timer: ReturnType<typeof setInterval> | null = null;
	#stopped = false;

	constructor(options: MeshTunnelOptions) {
		this.#mesh = options.mesh;
		this.#accept = options.accept;
		this.#connected = options.connected;
		this.#timeout = options.timeout ?? 15_000;
		this.#idleProbeMs = options.idleProbeMs ?? 30_000;
		this.#mesh.handle(OPEN, (from, body) => this.#onOpen(from, body));
		this.#mesh.handle(DATA, (from, body) => this.#onData(from, body));
		this.#mesh.handle(END, (from, body) => this.#onEnd(from, body));
		this.#mesh.handle(CLOSE, (from, body) => this.#onClose(from, body));
		this.#timer = setInterval(() => this.#sweep(), Math.max(1000, Math.floor(this.#idleProbeMs / 3)));
		this.#timer.unref();
	}

	get streams(): number {
		return this.#streams.size;
	}

	async connect(to: string, request: TunnelRequest, socket: Socket): Promise<void> {
		if (this.#stopped) throw new ClusterError("halted", "The tunnel is stopped");
		const key = new Uint8Array(randomBytes(ID_BYTES));
		socket.pause();
		const stream = this.#register(key, to, socket, false);
		try {
			await this.#mesh.request(to, OPEN, encoder.encode(JSON.stringify({ i: stream.id, s: request.service, a: request.address })), { timeout: this.#timeout });
		} catch (error) {
			this.#streams.delete(stream.id);
			stream.closed = true;
			stream.detach();
			throw error;
		}
		if (stream.closed) return;
		stream.ready = true;
		socket.resume();
		this.#pump(stream);
	}

	stop(): void {
		this.#stopped = true;
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = null;
		for (const stream of [...this.#streams.values()]) this.#destroy(stream, true);
	}

	#register(key: Uint8Array, peer: string, socket: Socket, ready: boolean): Stream {
		const stream: Stream = {
			id: Buffer.from(key).toString("hex"),
			key,
			peer,
			socket,
			queue: [],
			queued: 0,
			pumping: false,
			ready,
			localEnded: false,
			endSent: false,
			remoteEnded: false,
			closed: false,
			lastActivity: Date.now(),
			detach: () => undefined,
		};
		const onData = (chunk: Buffer): void => {
			stream.queue.push(chunk);
			stream.queued += chunk.byteLength;
			if (stream.queued >= HIGH_WATER) socket.pause();
			this.#pump(stream);
		};
		const onEnd = (): void => {
			stream.localEnded = true;
			this.#pump(stream);
		};
		const onError = (): void => this.#destroy(stream, true);
		const onClose = (): void => this.#destroy(stream, !(stream.endSent && stream.remoteEnded));
		stream.detach = () => {
			socket.off("data", onData);
			socket.off("end", onEnd);
			socket.off("error", onError);
			socket.off("close", onClose);
		};
		this.#streams.set(stream.id, stream);
		socket.on("data", onData);
		socket.on("end", onEnd);
		socket.on("error", onError);
		socket.on("close", onClose);
		return stream;
	}

	#pump(stream: Stream): void {
		if (stream.pumping || stream.closed || !stream.ready) return;
		stream.pumping = true;
		void (async () => {
			try {
				while (!stream.closed) {
					if (stream.queue.length === 0) {
						if (stream.localEnded && !stream.endSent) {
							stream.endSent = true;
							await this.#mesh.request(stream.peer, END, stream.key, { timeout: this.#timeout });
						}
						break;
					}
					const parts: Buffer[] = [];
					let size = 0;
					while (stream.queue.length > 0 && size < CHUNK_BYTES) {
						const next = stream.queue[0] as Buffer;
						if (size + next.byteLength > CHUNK_BYTES && size > 0) break;
						if (next.byteLength > CHUNK_BYTES) {
							parts.push(next.subarray(0, CHUNK_BYTES));
							stream.queue[0] = next.subarray(CHUNK_BYTES);
							size += CHUNK_BYTES;
							break;
						}
						parts.push(next);
						stream.queue.shift();
						size += next.byteLength;
					}
					stream.queued -= size;
					stream.lastActivity = Date.now();
					await this.#mesh.request(stream.peer, DATA, frame(stream.key, parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts)), {
						timeout: this.#timeout,
					});
					if (stream.queued < HIGH_WATER && !stream.closed && !stream.localEnded) stream.socket.resume();
				}
			} catch {
				this.#destroy(stream, true);
			} finally {
				stream.pumping = false;
			}
		})();
	}

	#destroy(stream: Stream, tell: boolean): void {
		if (stream.closed) return;
		stream.closed = true;
		this.#streams.delete(stream.id);
		stream.queue = [];
		stream.queued = 0;
		stream.socket.destroy();
		if (tell && !this.#stopped) void this.#mesh.request(stream.peer, CLOSE, stream.key, { timeout: this.#timeout }).catch(() => undefined);
	}

	#find(from: string, body: Uint8Array): { stream: Stream; chunk: Uint8Array } {
		if (body.byteLength < ID_BYTES) throw new ClusterError("invalid", "The tunnel message is too short");
		const stream = this.#streams.get(Buffer.from(body.subarray(0, ID_BYTES)).toString("hex"));
		if (!stream || stream.peer !== from) throw new ClusterError("refused", "The tunnel stream is not open here");
		return { stream, chunk: body.subarray(ID_BYTES) };
	}

	async #onOpen(from: string, body: Uint8Array): Promise<Uint8Array> {
		if (this.#stopped) throw new ClusterError("halted", "The tunnel is stopped");
		let request: { i?: unknown; s?: unknown; a?: unknown };
		try {
			request = JSON.parse(decoder.decode(body)) as typeof request;
		} catch {
			throw new ClusterError("invalid", "The tunnel request is not well formed");
		}
		if (
			typeof request.i !== "string" ||
			!/^[0-9a-f]{32}$/u.test(request.i) ||
			typeof request.s !== "string" ||
			request.s.length > 64 ||
			(request.a !== null && (typeof request.a !== "string" || request.a.length > 64)) ||
			this.#streams.has(request.i)
		) {
			throw new ClusterError("invalid", "The tunnel request is not well formed");
		}
		const accepted = await this.#accept(from, { service: request.s, address: request.a });
		const socket = await connectTarget(accepted.target, this.#timeout);
		if (accepted.preface && accepted.preface.byteLength > 0) socket.write(accepted.preface);
		this.#register(new Uint8Array(Buffer.from(request.i, "hex")), from, socket, true);
		return EMPTY;
	}

	async #onData(from: string, body: Uint8Array): Promise<Uint8Array> {
		const { stream, chunk } = this.#find(from, body);
		stream.lastActivity = Date.now();
		if (chunk.byteLength === 0 || stream.socket.destroyed) return EMPTY;
		if (!stream.socket.write(chunk)) {
			await new Promise<void>((resolve) => {
				const done = (): void => {
					stream.socket.off("drain", done);
					stream.socket.off("close", done);
					resolve();
				};
				stream.socket.once("drain", done);
				stream.socket.once("close", done);
			});
		}
		return EMPTY;
	}

	#onEnd(from: string, body: Uint8Array): Uint8Array {
		const { stream } = this.#find(from, body);
		stream.remoteEnded = true;
		stream.socket.end();
		return EMPTY;
	}

	#onClose(from: string, body: Uint8Array): Uint8Array {
		if (body.byteLength < ID_BYTES) return EMPTY;
		const stream = this.#streams.get(Buffer.from(body.subarray(0, ID_BYTES)).toString("hex"));
		if (stream && stream.peer === from) this.#destroy(stream, false);
		return EMPTY;
	}

	#sweep(): void {
		const now = Date.now();
		for (const stream of [...this.#streams.values()]) {
			if (this.#connected && !this.#connected(stream.peer)) {
				this.#destroy(stream, false);
				continue;
			}
			if (now - stream.lastActivity < this.#idleProbeMs || stream.pumping) continue;
			stream.lastActivity = now;
			void this.#mesh.request(stream.peer, DATA, frame(stream.key, EMPTY), { timeout: this.#timeout }).catch(() => this.#destroy(stream, false));
		}
	}
}
