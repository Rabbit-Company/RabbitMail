import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CertificateMaterial, CertificateStore, StoredAcmeAccount } from "@rabbitmail/acme";

async function writePrivate(path: string, content: string): Promise<void> {
	const temporary = `${path}.tmp`;
	const handle = await open(temporary, "w", 0o600);

	try {
		await handle.writeFile(content);
		await handle.sync();
	} finally {
		await handle.close();
	}

	await rename(temporary, path);
}

export class FileCertificateStore implements CertificateStore {
	readonly #directory: string;

	constructor(dataDirectory: string) {
		this.#directory = join(dataDirectory, "acme");
	}

	async #write(name: string, content: string): Promise<void> {
		await mkdir(this.#directory, { recursive: true, mode: 0o700 });
		await writePrivate(join(this.#directory, name), content);
	}

	async loadCertificate(): Promise<CertificateMaterial | null> {
		const material = Bun.file(join(this.#directory, "material.json"));
		if (await material.exists()) return (await material.json()) as CertificateMaterial;
		const cert = Bun.file(join(this.#directory, "cert.pem"));
		const key = Bun.file(join(this.#directory, "key.pem"));
		return (await cert.exists()) && (await key.exists()) ? { cert: await cert.text(), key: await key.text() } : null;
	}

	async saveCertificate(material: CertificateMaterial): Promise<void> {
		await this.#write("material.json", JSON.stringify(material));
	}

	async loadPendingCertificate(): Promise<CertificateMaterial | null> {
		const file = Bun.file(join(this.#directory, "pending.json"));
		return (await file.exists()) ? ((await file.json()) as CertificateMaterial) : null;
	}

	async savePendingCertificate(material: CertificateMaterial): Promise<void> {
		await this.#write("pending.json", JSON.stringify(material));
	}

	async clearPendingCertificate(): Promise<void> {
		await rm(join(this.#directory, "pending.json"), { force: true });
	}

	async loadAccount(): Promise<StoredAcmeAccount | null> {
		const file = Bun.file(join(this.#directory, "account.json"));
		return (await file.exists()) ? ((await file.json().catch(() => null)) as StoredAcmeAccount | null) : null;
	}

	async saveAccount(account: StoredAcmeAccount): Promise<void> {
		await this.#write("account.json", JSON.stringify(account));
	}
}
