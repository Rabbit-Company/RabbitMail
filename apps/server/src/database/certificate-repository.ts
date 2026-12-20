import type { SQL } from "bun";
import type { CertificateMaterial, CertificateStore, StoredAcmeAccount } from "@rabbitmail/acme";
import type { SecretCipher } from "../auth/secret-cipher.ts";

const CERTIFICATE = "mail-apps";
const PENDING_CERTIFICATE = "mail-apps-pending";
const ACCOUNT = "acme-account";

export class CertificateRepository implements CertificateStore {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async #load<T>(id: string): Promise<T | null> {
		const rows = await this.#database<Array<{ envelope: string }>>`
      SELECT envelope FROM rabbitmail_certificates WHERE id = ${id} LIMIT 1
    `;

		if (!rows[0]) {
			return null;
		}

		const plaintext = await this.#cipher.decrypt(`certificate:${id}`, Buffer.from(rows[0].envelope, "base64"));
		return JSON.parse(new TextDecoder().decode(plaintext)) as T;
	}

	async #save(id: string, value: unknown): Promise<void> {
		const envelope = Buffer.from(await this.#cipher.encrypt(`certificate:${id}`, new TextEncoder().encode(JSON.stringify(value)))).toString("base64");
		const updatedAt = new Date().toISOString();

		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_certificates WHERE id = ${id}`;
			await transaction`
        INSERT INTO rabbitmail_certificates (id, envelope, updated_at)
        VALUES (${id}, ${envelope}, ${updatedAt})
      `;
		});
	}

	async #delete(id: string): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_certificates WHERE id = ${id}`;
	}

	loadCertificate(): Promise<CertificateMaterial | null> {
		return this.#load<CertificateMaterial>(CERTIFICATE);
	}

	saveCertificate(material: CertificateMaterial): Promise<void> {
		return this.#save(CERTIFICATE, { cert: material.cert, key: material.key });
	}

	loadPendingCertificate(): Promise<CertificateMaterial | null> {
		return this.#load<CertificateMaterial>(PENDING_CERTIFICATE);
	}

	savePendingCertificate(material: CertificateMaterial): Promise<void> {
		return this.#save(PENDING_CERTIFICATE, { cert: material.cert, key: material.key });
	}

	clearPendingCertificate(): Promise<void> {
		return this.#delete(PENDING_CERTIFICATE);
	}

	loadAccount(): Promise<StoredAcmeAccount | null> {
		return this.#load<StoredAcmeAccount>(ACCOUNT);
	}

	saveAccount(account: StoredAcmeAccount): Promise<void> {
		return this.#save(ACCOUNT, account);
	}
}
