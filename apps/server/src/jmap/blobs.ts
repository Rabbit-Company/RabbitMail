import { readCalendarBlob } from "./calendar-blobs.ts";
import { readContactBlob } from "./contact-blobs.ts";
import { partAt, partBytes, parseMessage } from "./message.ts";
import type { JmapCall } from "./types.ts";

interface Upload {
	accountId: string;
	bytes: Uint8Array;
	type: string;
	expires: number;
}

export interface BlobContent {
	bytes: Uint8Array;
	type: string | null;
}

const UPLOAD_LIFETIME_MS = 60 * 60 * 1000;
const ACCOUNT_BUDGET = 100 * 1024 * 1024;
const TOTAL_BUDGET = 400 * 1024 * 1024;
const UPLOAD_ID = /^U[A-Za-z0-9_-]{32}$/u;
const BLOB_ID = /^(U[A-Za-z0-9_-]{32}|E[A-Za-z0-9_-]{43})(?:p(\d{1,4}(?:_\d{1,4}){0,20}))?$/u;

export class JmapUploads {
	readonly #blobs = new Map<string, Upload>();
	readonly #now: () => number;
	#total = 0;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	#sweep(): void {
		const now = this.#now();

		for (const [id, upload] of this.#blobs) {
			if (upload.expires <= now) {
				this.#remove(id);
			}
		}
	}

	#remove(id: string): void {
		const upload = this.#blobs.get(id);

		if (upload) {
			this.#total -= upload.bytes.byteLength;
			upload.bytes.fill(0);
			this.#blobs.delete(id);
		}
	}

	#used(accountId: string): number {
		let used = 0;

		for (const upload of this.#blobs.values()) {
			if (upload.accountId === accountId) {
				used += upload.bytes.byteLength;
			}
		}

		return used;
	}

	put(accountId: string, bytes: Uint8Array, type: string): string | null {
		this.#sweep();

		if (this.#total + bytes.byteLength > TOTAL_BUDGET) {
			return null;
		}

		while (this.#used(accountId) + bytes.byteLength > ACCOUNT_BUDGET) {
			const oldest = [...this.#blobs].find(([, upload]) => upload.accountId === accountId);

			if (!oldest) {
				return null;
			}

			this.#remove(oldest[0]);
		}

		const id = `U${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")}`;
		this.#blobs.set(id, { accountId, bytes, type, expires: this.#now() + UPLOAD_LIFETIME_MS });
		this.#total += bytes.byteLength;
		return id;
	}

	get(accountId: string, id: string): BlobContent | null {
		const upload = UPLOAD_ID.test(id) ? this.#blobs.get(id) : undefined;

		if (!upload || upload.accountId !== accountId || upload.expires <= this.#now()) {
			return null;
		}

		return { bytes: upload.bytes, type: upload.type };
	}

	clear(): void {
		for (const id of [...this.#blobs.keys()]) {
			this.#remove(id);
		}
	}
}

export function emailBlobId(recordId: string): string {
	return `E${recordId}`;
}

export async function loadEmail(call: JmapCall, recordId: string): Promise<Buffer | null> {
	if (!/^[A-Za-z0-9_-]{43}$/u.test(recordId) || !(await call.index()).some((entry) => entry.recordId === recordId)) {
		return null;
	}

	return call.services.mailboxStore.load(call.accountId, call.vault, recordId).catch(() => null);
}

export async function readBlob(call: JmapCall, blobId: string): Promise<BlobContent | null> {
	const match = BLOB_ID.exec(blobId);

	if (!match) {
		return (await readContactBlob(call, blobId)) ?? readCalendarBlob(call, blobId);
	}

	const base = match[1]!;
	const whole: BlobContent | null = base.startsWith("U")
		? call.services.uploads.get(call.accountId, base)
		: await loadEmail(call, base.slice(1)).then((bytes) => (bytes ? { bytes, type: "message/rfc822" } : null));

	if (!whole || match[2] === undefined) {
		return whole;
	}

	const message = parseMessage(whole.bytes);
	const node = partAt(message.root, match[2]);

	if (!node || node.type === "multipart") {
		return null;
	}

	return { bytes: partBytes(message.raw, node), type: `${node.type}/${node.subtype}` };
}
