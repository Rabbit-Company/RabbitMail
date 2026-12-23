import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { InboundEnvelope } from "@rabbitmail/smtp";
import { sealMessage } from "@rabbitmail/vault";
import { addressDigest, deniedAddress, transferId, validTransferId } from "./protocol.ts";

export interface HeldMessage {
	id: string;
	size: number;
	heldAt: number;
}

export interface AddressDirectory {
	version: string;
	salt: string;
	digests: string[];
}

interface QueueState {
	key: string | null;
	directory: AddressDirectory | null;
}

const SEALED = ".sealed";

export function heldMessageContext(id: string): string {
	return `edge-queue:${id}`;
}

export function packHeldMessage(envelope: InboundEnvelope, raw: Uint8Array): Uint8Array {
	const header = new TextEncoder().encode(
		JSON.stringify({
			sender: envelope.sender,
			recipients: envelope.recipients,
			remoteAddress: envelope.remoteAddress,
			helo: envelope.helo,
			secure: envelope.secure ?? false,
		}),
	);
	const packed = new Uint8Array(4 + header.length + raw.byteLength);
	new DataView(packed.buffer).setUint32(0, header.length, false);
	packed.set(header, 4);
	packed.set(raw, 4 + header.length);
	return packed;
}

export function unpackHeldMessage(packed: Uint8Array): { envelope: unknown; raw: Uint8Array } | null {
	if (packed.byteLength < 4) {
		return null;
	}

	const length = new DataView(packed.buffer, packed.byteOffset, packed.byteLength).getUint32(0, false);

	if (length > 64 * 1024 || 4 + length > packed.byteLength) {
		return null;
	}

	try {
		return {
			envelope: JSON.parse(new TextDecoder().decode(packed.subarray(4, 4 + length))),
			raw: packed.subarray(4 + length),
		};
	} catch {
		return null;
	}
}

async function writeDurably(path: string, data: Uint8Array): Promise<void> {
	const temporary = `${path}.tmp`;
	const handle = await open(temporary, "w", 0o600);

	try {
		await handle.writeFile(data);
		await handle.sync();
	} finally {
		await handle.close();
	}

	await rename(temporary, path);
}

export class EdgeQueue {
	readonly #directory: string;
	readonly #maxBytes: number;
	readonly #held = new Map<string, HeldMessage>();
	#state: QueueState = { key: null, directory: null };
	#digests = new Set<string>();
	#bytes = 0;
	#saving: Promise<void> = Promise.resolve();

	constructor(directory: string, maxBytes: number) {
		this.#directory = directory;
		this.#maxBytes = maxBytes;
	}

	get active(): boolean {
		return this.#state.key !== null && this.#state.directory !== null;
	}

	get bytes(): number {
		return this.#bytes;
	}

	get count(): number {
		return this.#held.size;
	}

	get directoryVersion(): string | null {
		return this.#state.directory?.version ?? null;
	}

	async load(): Promise<this> {
		await mkdir(this.#directory, { recursive: true, mode: 0o700 });

		try {
			const parsed = JSON.parse(await Bun.file(join(this.#directory, "state.json")).text()) as QueueState;
			this.#state = { key: parsed.key ?? null, directory: parsed.directory ?? null };
			this.#digests = new Set(this.#state.directory?.digests ?? []);
		} catch {
			this.#state = { key: null, directory: null };
		}

		for (const name of await readdir(this.#directory)) {
			if (name.endsWith(".tmp")) {
				await rm(join(this.#directory, name), { force: true });
				continue;
			}

			const id = name.slice(0, -SEALED.length);

			if (name.endsWith(SEALED) && validTransferId(id)) {
				const info = await stat(join(this.#directory, name));
				this.#held.set(id, { id, size: info.size, heldAt: info.mtimeMs });
				this.#bytes += info.size;
			}
		}

		return this;
	}

	#save(): Promise<void> {
		const next = this.#saving
			.catch(() => undefined)
			.then(() => writeDurably(join(this.#directory, "state.json"), new TextEncoder().encode(JSON.stringify(this.#state))));
		this.#saving = next;
		return next;
	}

	async flush(): Promise<void> {
		await this.#saving.catch(() => undefined);
	}

	async setKey(key: string | null): Promise<void> {
		if (key === this.#state.key) {
			return;
		}

		this.#state = { key, directory: key === null ? null : this.#state.directory };
		this.#digests = new Set(this.#state.directory?.digests ?? []);
		await this.#save();
	}

	async setDirectory(directory: AddressDirectory): Promise<void> {
		this.#state = { ...this.#state, directory };
		this.#digests = new Set(directory.digests);
		await this.#save();
	}

	async knows(email: string): Promise<boolean> {
		const salt = this.#state.directory?.salt;
		if (salt === undefined) {
			return false;
		}

		const address = email.trim().toLowerCase();
		const domain = address.slice(address.lastIndexOf("@") + 1);
		const at = address.lastIndexOf("@");
		const plus = address.indexOf("+");
		const base = plus > 0 && plus < at ? `${address.slice(0, plus)}${address.slice(at)}` : null;

		if (
			this.#digests.has(await addressDigest(salt, deniedAddress(address))) ||
			(base !== null && this.#digests.has(await addressDigest(salt, deniedAddress(base))))
		) {
			return false;
		}

		return (
			this.#digests.has(await addressDigest(salt, address)) ||
			(base !== null && this.#digests.has(await addressDigest(salt, base))) ||
			this.#digests.has(await addressDigest(salt, `*@${domain}`))
		);
	}

	async hold(envelope: InboundEnvelope, raw: Uint8Array): Promise<string | null> {
		const key = this.#state.key;

		if (!key) {
			return null;
		}

		const id = transferId();
		const packed = packHeldMessage(envelope, raw);
		let sealed: Uint8Array;

		try {
			sealed = await sealMessage(Buffer.from(key, "base64url"), packed, heldMessageContext(id));
		} finally {
			packed.fill(0);
		}

		if (this.#bytes + sealed.byteLength > this.#maxBytes) {
			return null;
		}

		this.#bytes += sealed.byteLength;

		try {
			await writeDurably(join(this.#directory, `${id}${SEALED}`), sealed);
		} catch (error) {
			this.#bytes -= sealed.byteLength;
			throw error;
		}

		this.#held.set(id, { id, size: sealed.byteLength, heldAt: Date.now() });
		return id;
	}

	list(): HeldMessage[] {
		return [...this.#held.values()].sort((left, right) => left.heldAt - right.heldAt);
	}

	async read(id: string): Promise<Uint8Array> {
		return new Uint8Array(await Bun.file(join(this.#directory, `${id}${SEALED}`)).arrayBuffer());
	}

	async release(id: string): Promise<void> {
		const message = this.#held.get(id);

		if (!message) {
			return;
		}

		await rm(join(this.#directory, `${id}${SEALED}`), { force: true });
		this.#held.delete(id);
		this.#bytes -= message.size;
	}
}
