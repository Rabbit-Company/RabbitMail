import type { Socket } from "node:net";
import { CHUNK_BYTES, MAX_RELAY_BACKLOG_BYTES, RELAY_WINDOW_BYTES } from "./protocol.ts";

export interface RelayTransport {
	data(id: string, chunk: Uint8Array): boolean;
	credit(id: string, bytes: number): void;
	close(id: string): void;
}

interface Stream {
	socket: Socket;
	sendWindow: number;
	received: number;
	consumed: number;
	closeSent: boolean;
	closeReceived: boolean;
}

const CREDIT_STEP = RELAY_WINDOW_BYTES / 4;
const FLUSH_TIMEOUT_MS = 60_000;

export class RelayStreams {
	readonly #transport: RelayTransport;
	readonly #streams = new Map<string, Stream>();

	constructor(transport: RelayTransport) {
		this.#transport = transport;
	}

	get size(): number {
		return this.#streams.size;
	}

	has(id: string): boolean {
		return this.#streams.has(id);
	}

	attach(id: string, socket: Socket): void {
		const stream: Stream = { socket, sendWindow: RELAY_WINDOW_BYTES, received: 0, consumed: 0, closeSent: false, closeReceived: false };
		this.#streams.set(id, stream);
		socket.setNoDelay(true);
		socket.on("data", (chunk: Buffer) => this.#outgoing(id, stream, chunk));
		socket.on("error", () => undefined);
		socket.on("end", () => this.#sendClose(id, stream));
		socket.on("close", () => this.#sendClose(id, stream));
	}

	#outgoing(id: string, stream: Stream, chunk: Buffer): void {
		if (stream.closeSent) {
			return;
		}

		for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_BYTES) {
			if (!this.#transport.data(id, chunk.subarray(offset, offset + CHUNK_BYTES))) {
				stream.socket.destroy();
				return;
			}
		}

		stream.sendWindow -= chunk.byteLength;

		if (stream.sendWindow <= 0) {
			stream.socket.pause();
		}
	}

	#sendClose(id: string, stream: Stream): void {
		if (stream.closeSent) {
			return;
		}

		stream.closeSent = true;
		this.#transport.close(id);
		this.#forget(id, stream);
	}

	#forget(id: string, stream: Stream): void {
		if (stream.closeSent && stream.closeReceived && this.#streams.get(id) === stream) {
			this.#streams.delete(id);
		}
	}

	data(id: string, chunk: Uint8Array): boolean {
		const stream = this.#streams.get(id);

		if (!stream || stream.closeReceived) {
			return false;
		}

		if (stream.socket.destroyed || stream.socket.writableEnded) {
			return true;
		}

		stream.received += chunk.byteLength;

		if (stream.received > MAX_RELAY_BACKLOG_BYTES) {
			return false;
		}

		stream.socket.write(Uint8Array.from(chunk), () => {
			stream.received -= chunk.byteLength;
			stream.consumed += chunk.byteLength;

			if (stream.consumed >= CREDIT_STEP && !stream.closeReceived) {
				this.#transport.credit(id, stream.consumed);
				stream.consumed = 0;
			}
		});
		return true;
	}

	credit(id: string, bytes: number): void {
		const stream = this.#streams.get(id);

		if (!stream) {
			return;
		}

		stream.sendWindow = Math.min(RELAY_WINDOW_BYTES, stream.sendWindow + bytes);

		if (stream.sendWindow > 0) {
			stream.socket.resume();
		}
	}

	closed(id: string): void {
		const stream = this.#streams.get(id);

		if (!stream) {
			return;
		}

		stream.closeReceived = true;
		this.#sendClose(id, stream);
		this.#forget(id, stream);
		stream.socket.resume();
		stream.socket.end();
		const timer = setTimeout(() => stream.socket.destroy(), FLUSH_TIMEOUT_MS);
		timer.unref();
		stream.socket.once("close", () => clearTimeout(timer));
	}

	destroyAll(): void {
		const streams = [...this.#streams.values()];
		this.#streams.clear();

		for (const stream of streams) {
			stream.closeSent = true;
			stream.closeReceived = true;
			stream.socket.destroy();
		}
	}
}
