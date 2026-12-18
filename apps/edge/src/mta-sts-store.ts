import { mkdir, open, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { CachedMtaStsPolicy, MtaStsPolicyStore } from "@rabbitmail/smtp";

const MAX_ENTRIES = 10_000;

export class FileMtaStsPolicyStore implements MtaStsPolicyStore {
	readonly #path: string;
	#entries: Map<string, CachedMtaStsPolicy> | null = null;
	#writing: Promise<void> = Promise.resolve();

	constructor(path: string) {
		this.#path = path;
	}

	async #load(): Promise<Map<string, CachedMtaStsPolicy>> {
		if (!this.#entries) {
			const entries = new Map<string, CachedMtaStsPolicy>();

			try {
				const stored = JSON.parse(await Bun.file(this.#path).text()) as CachedMtaStsPolicy[];

				for (const policy of Array.isArray(stored) ? stored : []) {
					if (typeof policy?.domain === "string" && typeof policy.expiresAt === "number") {
						entries.set(policy.domain, policy);
					}
				}
			} catch {
				entries.clear();
			}

			this.#entries = entries;
		}

		return this.#entries;
	}

	async get(domain: string): Promise<CachedMtaStsPolicy | null> {
		return (await this.#load()).get(domain) ?? null;
	}

	async put(policy: CachedMtaStsPolicy): Promise<void> {
		const entries = await this.#load();
		entries.delete(policy.domain);
		entries.set(policy.domain, policy);

		for (const [domain, entry] of entries) {
			if (entries.size <= MAX_ENTRIES && entry.expiresAt > policy.fetchedAt) {
				break;
			}

			entries.delete(domain);
		}

		const snapshot = JSON.stringify([...entries.values()]);
		this.#writing = this.#writing.then(() => this.#write(snapshot)).catch(() => undefined);
		await this.#writing;
	}

	async #write(content: string): Promise<void> {
		await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
		const temporary = `${this.#path}.tmp`;
		const handle = await open(temporary, "w", 0o600);

		try {
			await handle.writeFile(content);
			await handle.sync();
		} finally {
			await handle.close();
		}

		await rename(temporary, this.#path);
	}
}
