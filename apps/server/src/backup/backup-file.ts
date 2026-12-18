import { argon2 } from "node:crypto";

const MAGIC = new TextEncoder().encode("RMBACKUP");
const FORMAT_VERSION = 1;
const KDF_ARGON2ID = 1;
const HEADER_BYTES = MAGIC.length + 2 + 12 + 16 + 7;
const FRAME_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const RECORD_HEADER_BYTES = 9;
const MAX_NAME_BYTES = 4096;

export const MIN_PASSPHRASE_LENGTH = 12;

export const RecordType = {
	Manifest: 1,
	CredentialKey: 2,
	Rows: 3,
	Blob: 4,
	End: 5,
} as const;

export type RecordType = (typeof RecordType)[keyof typeof RecordType];

const RECORD_TYPES = new Set<number>(Object.values(RecordType));

export interface BackupRecord {
	type: RecordType;
	name: string;
	data: Uint8Array;
}

export interface KdfParameters {
	memory: number;
	passes: number;
	parallelism: number;
}

export class BackupFormatError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BackupFormatError";
	}
}

const DEFAULT_KDF: KdfParameters = { memory: 65536, passes: 3, parallelism: 4 };
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function deriveKey(passphrase: string, salt: Uint8Array, parameters: KdfParameters): Promise<CryptoKey> {
	return new Promise((resolve, reject) => {
		argon2("argon2id", { message: passphrase, nonce: salt, tagLength: 32, ...parameters }, (error, derived) => {
			if (error) {
				reject(error);
				return;
			}

			crypto.subtle.importKey("raw", Uint8Array.from(derived), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]).then(resolve, reject);
		});
	});
}

function frameNonce(prefix: Uint8Array, counter: number, last: boolean): Uint8Array<ArrayBuffer> {
	const nonce = new Uint8Array(12);
	nonce.set(prefix, 0);
	new DataView(nonce.buffer).setUint32(7, counter);
	nonce[11] = last ? 1 : 0;
	return nonce;
}

function header(parameters: KdfParameters, salt: Uint8Array, prefix: Uint8Array): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(HEADER_BYTES);
	const view = new DataView(bytes.buffer);
	bytes.set(MAGIC, 0);
	bytes[MAGIC.length] = FORMAT_VERSION;
	bytes[MAGIC.length + 1] = KDF_ARGON2ID;
	view.setUint32(MAGIC.length + 2, parameters.memory);
	view.setUint32(MAGIC.length + 6, parameters.passes);
	view.setUint32(MAGIC.length + 10, parameters.parallelism);
	bytes.set(salt, MAGIC.length + 14);
	bytes.set(prefix, MAGIC.length + 30);
	return bytes;
}

function parseHeader(bytes: Uint8Array): { parameters: KdfParameters; salt: Uint8Array; prefix: Uint8Array } {
	if (bytes.length < HEADER_BYTES || !MAGIC.every((byte, index) => bytes[index] === byte)) {
		throw new BackupFormatError("This is not a RabbitMail backup");
	}

	if (bytes[MAGIC.length] !== FORMAT_VERSION || bytes[MAGIC.length + 1] !== KDF_ARGON2ID) {
		throw new BackupFormatError("This backup was made by a newer RabbitMail");
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const parameters = {
		memory: view.getUint32(MAGIC.length + 2),
		passes: view.getUint32(MAGIC.length + 6),
		parallelism: view.getUint32(MAGIC.length + 10),
	};

	if (
		parameters.memory < 8 * 1024 ||
		parameters.memory > 4 * 1024 * 1024 ||
		parameters.passes < 1 ||
		parameters.passes > 64 ||
		parameters.parallelism < 1 ||
		parameters.parallelism > 64
	) {
		throw new BackupFormatError("The backup header is damaged");
	}

	return {
		parameters,
		salt: bytes.slice(MAGIC.length + 14, MAGIC.length + 30),
		prefix: bytes.slice(MAGIC.length + 30, HEADER_BYTES),
	};
}

export interface ByteSink {
	write(bytes: Uint8Array): Promise<void>;
}

export class BackupWriter {
	readonly #sink: ByteSink;
	readonly #key: CryptoKey;
	readonly #header: Uint8Array<ArrayBuffer>;
	readonly #prefix: Uint8Array;
	#buffer = new Uint8Array(FRAME_BYTES);
	#filled = 0;
	#counter = 0;
	#finished = false;

	private constructor(sink: ByteSink, key: CryptoKey, headerBytes: Uint8Array<ArrayBuffer>, prefix: Uint8Array) {
		this.#sink = sink;
		this.#key = key;
		this.#header = headerBytes;
		this.#prefix = prefix;
	}

	static async open(sink: ByteSink, passphrase: string, parameters: KdfParameters = DEFAULT_KDF): Promise<BackupWriter> {
		const salt = crypto.getRandomValues(new Uint8Array(16));
		const prefix = crypto.getRandomValues(new Uint8Array(7));
		const headerBytes = header(parameters, salt, prefix);
		const writer = new BackupWriter(sink, await deriveKey(passphrase, salt, parameters), headerBytes, prefix);
		await sink.write(headerBytes);
		return writer;
	}

	async #flush(last: boolean): Promise<void> {
		if (this.#counter === 0xffffffff) {
			throw new BackupFormatError("The backup is too large");
		}

		const ciphertext = new Uint8Array(
			await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv: frameNonce(this.#prefix, this.#counter, last), additionalData: this.#header, tagLength: 128 },
				this.#key,
				this.#buffer.subarray(0, this.#filled),
			),
		);
		const length = new Uint8Array(4);
		new DataView(length.buffer).setUint32(0, ciphertext.length);
		await this.#sink.write(length);
		await this.#sink.write(ciphertext);
		this.#counter += 1;
		this.#filled = 0;
	}

	async #append(bytes: Uint8Array): Promise<void> {
		let offset = 0;

		while (offset < bytes.length) {
			if (this.#filled === FRAME_BYTES) {
				await this.#flush(false);
			}

			const taken = Math.min(FRAME_BYTES - this.#filled, bytes.length - offset);
			this.#buffer.set(bytes.subarray(offset, offset + taken), this.#filled);
			this.#filled += taken;
			offset += taken;
		}
	}

	async record(type: RecordType, name: string, data: Uint8Array): Promise<void> {
		if (this.#finished) {
			throw new Error("The backup is already finished");
		}

		const nameBytes = encoder.encode(name);

		if (nameBytes.length > MAX_NAME_BYTES || data.length > 0xffffffff) {
			throw new BackupFormatError("A backup record is too large");
		}

		const recordHeader = new Uint8Array(RECORD_HEADER_BYTES);
		const view = new DataView(recordHeader.buffer);
		recordHeader[0] = type;
		view.setUint32(1, nameBytes.length);
		view.setUint32(5, data.length);
		await this.#append(recordHeader);
		await this.#append(nameBytes);
		await this.#append(data);
	}

	async finish(): Promise<void> {
		if (!this.#finished) {
			this.#finished = true;
			await this.#flush(true);
		}
	}
}

class ChunkQueue {
	readonly #source: AsyncIterator<Uint8Array>;
	#chunks: Uint8Array[] = [];
	#available = 0;
	#done = false;

	constructor(source: AsyncIterable<Uint8Array>) {
		this.#source = source[Symbol.asyncIterator]();
	}

	async #fill(needed: number): Promise<boolean> {
		while (this.#available < needed && !this.#done) {
			const next = await this.#source.next();

			if (next.done) {
				this.#done = true;
			} else if (next.value.length > 0) {
				this.#chunks.push(next.value);
				this.#available += next.value.length;
			}
		}

		return this.#available >= needed;
	}

	async atEnd(): Promise<boolean> {
		return !(await this.#fill(1));
	}

	async read(length: number, truncated: string): Promise<Uint8Array<ArrayBuffer>> {
		if (!(await this.#fill(length))) {
			throw new BackupFormatError(truncated);
		}

		const result = new Uint8Array(length);
		let offset = 0;

		while (offset < length) {
			const chunk = this.#chunks[0] as Uint8Array;
			const taken = Math.min(chunk.length, length - offset);
			result.set(chunk.subarray(0, taken), offset);
			offset += taken;

			if (taken === chunk.length) {
				this.#chunks.shift();
			} else {
				this.#chunks[0] = chunk.subarray(taken);
			}
		}

		this.#available -= length;
		return result;
	}
}

async function* decryptFrames(source: AsyncIterable<Uint8Array>, passphrase: string): AsyncGenerator<Uint8Array> {
	const input = new ChunkQueue(source);
	const headerBytes = await input.read(HEADER_BYTES, "This is not a RabbitMail backup");
	const { parameters, salt, prefix } = parseHeader(headerBytes);
	const key = await deriveKey(passphrase, salt, parameters);
	let counter = 0;

	for (;;) {
		if (await input.atEnd()) {
			throw new BackupFormatError("The backup is incomplete. The file ends before its last part");
		}

		const length = new DataView((await input.read(4, "The backup is incomplete")).buffer).getUint32(0);

		if (length < TAG_BYTES || length > FRAME_BYTES + TAG_BYTES) {
			throw new BackupFormatError("The backup is damaged");
		}

		const ciphertext = await input.read(length, "The backup is incomplete");
		let plaintext: Uint8Array | null = null;
		let last = false;

		for (const candidate of [false, true]) {
			try {
				plaintext = new Uint8Array(
					await crypto.subtle.decrypt(
						{ name: "AES-GCM", iv: frameNonce(prefix, counter, candidate), additionalData: headerBytes, tagLength: 128 },
						key,
						ciphertext,
					),
				);
				last = candidate;
				break;
			} catch {
				plaintext = null;
			}
		}

		if (!plaintext) {
			throw new BackupFormatError(counter === 0 ? "The passphrase is wrong or the backup is damaged" : "The backup is damaged");
		}

		yield plaintext;
		counter += 1;

		if (last) {
			if (!(await input.atEnd())) {
				throw new BackupFormatError("The backup has unexpected data after its end");
			}

			return;
		}
	}
}

export async function* readBackup(source: AsyncIterable<Uint8Array>, passphrase: string): AsyncGenerator<BackupRecord> {
	const plaintext = new ChunkQueue(decryptFrames(source, passphrase));

	while (!(await plaintext.atEnd())) {
		const recordHeader = await plaintext.read(RECORD_HEADER_BYTES, "The backup is damaged");
		const view = new DataView(recordHeader.buffer);
		const type = recordHeader[0] ?? 0;
		const nameLength = view.getUint32(1);
		const dataLength = view.getUint32(5);

		if (!RECORD_TYPES.has(type) || nameLength > MAX_NAME_BYTES) {
			throw new BackupFormatError("The backup is damaged");
		}

		const name = decoder.decode(await plaintext.read(nameLength, "The backup is damaged"));
		yield { type: type as RecordType, name, data: await plaintext.read(dataLength, "The backup is damaged") };
	}
}
