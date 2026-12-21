import type { SQL } from "bun";
import type { SecretCipher } from "../auth/secret-cipher.ts";
import { generateVapidKeys, importVapidPrivateKey, type PushTarget, type VapidKeys } from "../services/web-push.ts";

const KEY_ID = "vapid";
const KEY_CONTEXT = "push:vapid";
export const MAX_PUSH_SUBSCRIPTIONS = 20;
export const PUSH_PLATFORMS = ["web", "android"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

interface KeyRow {
	public_key: string;
	encrypted_private_key: string;
}

interface SubscriptionRow {
	id: string;
	endpoint: string;
	p256dh: string;
	auth: string;
	platform: string;
	preview: number | bigint | boolean;
}

export interface PushSubscription extends PushTarget {
	id: string;
	platform: PushPlatform;
	preview: boolean;
}

export interface SavePushSubscription extends PushTarget {
	platform: PushPlatform;
	preview: boolean;
}

async function endpointHash(endpoint: string): Promise<string> {
	return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint))).toString("hex");
}

export class PushKeyRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;
	#keys: Promise<VapidKeys> | null = null;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	keys(): Promise<VapidKeys> {
		this.#keys ??= this.#load().catch((error: unknown) => {
			this.#keys = null;
			throw error;
		});
		return this.#keys;
	}

	async publicKey(): Promise<string> {
		return (await this.keys()).publicKey;
	}

	async #read(): Promise<KeyRow | null> {
		const rows = await this.#database<KeyRow[]>`
      SELECT public_key, encrypted_private_key FROM rabbitmail_push_keys WHERE id = ${KEY_ID} LIMIT 1
    `;
		return rows[0] ?? null;
	}

	async #load(): Promise<VapidKeys> {
		let row = await this.#read();

		if (!row) {
			const generated = await generateVapidKeys();

			try {
				const sealed = await this.#cipher.encrypt(KEY_CONTEXT, generated.privateKey);
				await this.#database`
          INSERT INTO rabbitmail_push_keys (id, public_key, encrypted_private_key, created_at)
          VALUES (${KEY_ID}, ${generated.publicKey}, ${Buffer.from(sealed).toString("base64url")}, ${new Date().toISOString()})
        `.catch(() => undefined);
			} finally {
				generated.privateKey.fill(0);
			}

			row = await this.#read();
		}

		if (!row) {
			throw new Error("Push keys could not be created");
		}

		const pkcs8 = await this.#cipher.decrypt(KEY_CONTEXT, Uint8Array.from(Buffer.from(row.encrypted_private_key, "base64url")));

		try {
			return { publicKey: row.public_key, privateKey: await importVapidPrivateKey(pkcs8) };
		} finally {
			pkcs8.fill(0);
		}
	}
}

export class PushSubscriptionRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async save(accountId: string, sessionHash: string, input: SavePushSubscription, now = new Date()): Promise<void> {
		const hash = await endpointHash(input.endpoint);
		const at = now.toISOString();
		const preview = input.preview ? 1 : 0;

		await this.#database.begin(async (transaction) => {
			const existing = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_push_subscriptions WHERE account_id = ${accountId} AND endpoint_hash = ${hash} LIMIT 1
      `;

			if (existing[0]) {
				await transaction`
          UPDATE rabbitmail_push_subscriptions
          SET session_hash = ${sessionHash}, endpoint = ${input.endpoint}, p256dh = ${input.p256dh}, auth = ${input.auth},
              platform = ${input.platform}, preview = ${preview}, updated_at = ${at}
          WHERE id = ${existing[0].id}
        `;
				return;
			}

			const stale = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_push_subscriptions WHERE account_id = ${accountId} ORDER BY updated_at DESC, id DESC
      `;

			for (const row of stale.slice(MAX_PUSH_SUBSCRIPTIONS - 1)) {
				await transaction`DELETE FROM rabbitmail_push_subscriptions WHERE id = ${row.id}`;
			}

			await transaction`
        INSERT INTO rabbitmail_push_subscriptions
          (id, account_id, session_hash, endpoint_hash, endpoint, p256dh, auth, platform, preview, created_at, updated_at)
        VALUES (${crypto.randomUUID()}, ${accountId}, ${sessionHash}, ${hash}, ${input.endpoint}, ${input.p256dh}, ${input.auth},
                ${input.platform}, ${preview}, ${at}, ${at})
      `;
		});
	}

	async remove(accountId: string, endpoint: string): Promise<boolean> {
		const hash = await endpointHash(endpoint);
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_push_subscriptions WHERE account_id = ${accountId} AND endpoint_hash = ${hash} LIMIT 1
    `;

		if (!rows[0]) {
			return false;
		}

		await this.#database`DELETE FROM rabbitmail_push_subscriptions WHERE id = ${rows[0].id}`;
		return true;
	}

	async removeById(id: string): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_push_subscriptions WHERE id = ${id}`;
	}

	async forAccount(accountId: string, now = new Date()): Promise<PushSubscription[]> {
		await this.#database`
      DELETE FROM rabbitmail_push_subscriptions
      WHERE account_id = ${accountId}
        AND NOT EXISTS (
          SELECT 1 FROM rabbitmail_sessions
          WHERE rabbitmail_sessions.token_hash = rabbitmail_push_subscriptions.session_hash
            AND rabbitmail_sessions.account_id = rabbitmail_push_subscriptions.account_id
            AND rabbitmail_sessions.expires_at > ${now.toISOString()}
        )
    `;
		const rows = await this.#database<SubscriptionRow[]>`
      SELECT id, endpoint, p256dh, auth, platform, preview
      FROM rabbitmail_push_subscriptions
      WHERE account_id = ${accountId}
      ORDER BY created_at ASC, id ASC
    `;
		return rows.map((row) => ({
			id: row.id,
			endpoint: row.endpoint,
			p256dh: row.p256dh,
			auth: row.auth,
			platform: row.platform === "android" ? "android" : "web",
			preview: Number(row.preview) === 1,
		}));
	}
}
