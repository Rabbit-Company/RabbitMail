import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newPairingCode, pairingDigest } from "@rabbitmail/edge-link";

interface PairingFile {
	digest: string;
	createdAt: string;
}

export class PairingStore {
	readonly #path: string;
	#cached: { mtime: number; digest: string | null } | null = null;

	constructor(dataDirectory: string) {
		mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
		this.#path = join(dataDirectory, "pairing.json");
	}

	exists(): boolean {
		return existsSync(this.#path);
	}

	digest(): string | null {
		let mtime: number;

		try {
			mtime = Bun.file(this.#path).lastModified;
		} catch {
			return null;
		}

		if (this.#cached?.mtime === mtime) {
			return this.#cached.digest;
		}

		let digest: string | null = null;

		try {
			const parsed = JSON.parse(readFileSync(this.#path, "utf8")) as Partial<PairingFile>;
			digest = typeof parsed.digest === "string" && /^[0-9a-f]{64}$/u.test(parsed.digest) ? parsed.digest : null;
		} catch {
			digest = null;
		}

		this.#cached = { mtime, digest };
		return digest;
	}

	async create(): Promise<string> {
		const code = newPairingCode();
		const file: PairingFile = { digest: await pairingDigest(code), createdAt: new Date().toISOString() };
		const temporary = `${this.#path}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
		chmodSync(temporary, 0o600);
		renameSync(temporary, this.#path);
		this.#cached = null;
		return code;
	}
}

export function printPairingCode(code: string, hostname: string): void {
	console.log("");
	console.log("Pair this edge server with RabbitMail");
	console.log(`Address: ${hostname}`);
	console.log(`Pairing code: ${code}`);
	console.log("Enter both on the Edge servers page of the RabbitMail console. The code is shown only now.");
	console.log("");
}
