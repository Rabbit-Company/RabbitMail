import type { SQL } from "bun";

export type LicenseKind = "storage" | "send";

interface LicenseRow {
	id: string;
	kind: LicenseKind;
	storage_bytes: number | bigint | string | null;
	duration_days: number | bigint | string | null;
	send_credits: number | bigint | string | null;
	label: string;
	redeemed_by: string | null;
	redeemed_domain_id: string | null;
	redeemed_at: string | null;
	entitlement_expires_at: string | null;
	revoked_at: string | null;
	created_at: string;
}

interface SecretLicenseRow extends LicenseRow {
	secret_hash: string;
}

export interface LicenseKey {
	id: string;
	kind: LicenseKind;
	storageBytes: number | null;
	durationDays: number | null;
	sendCredits: number | null;
	label: string;
	redeemedBy: string | null;
	redeemedDomainId: string | null;
	redeemedAt: string | null;
	entitlementExpiresAt: string | null;
	revokedAt: string | null;
	createdAt: string;
}

export interface CreatedLicenseKey extends LicenseKey {
	key: string;
}

export interface CreateLicenseBatchInput {
	kind: LicenseKind;
	storageMegabytes: number | null;
	durationDays: number | null;
	sendCredits: number | null;
	quantity: number;
	label: string;
}

export interface StorageGrant {
	bytes: number;
	expiresAt: string;
}

export interface LicenseEntitlements {
	scope: "account" | "domain";
	domainId: string | null;
	activeStorageBytes: number;
	storageGrants: StorageGrant[];
	sendCreditsTotal: number;
	sendCreditsUsed: number;
	sendCreditsRemaining: number;
}

export class InvalidLicenseKeyError extends Error {
	constructor() {
		super("License key is invalid, revoked or already redeemed");
		this.name = "InvalidLicenseKeyError";
	}
}

function safeNumber(value: number | bigint | string): number {
	const number = Number(value);

	if (!Number.isSafeInteger(number) || number < 0) {
		throw new TypeError("Stored license value is invalid");
	}

	return number;
}

function licenseFromRow(row: LicenseRow): LicenseKey {
	return {
		id: row.id,
		kind: row.kind,
		storageBytes: row.storage_bytes === null ? null : safeNumber(row.storage_bytes),
		durationDays: row.duration_days === null ? null : safeNumber(row.duration_days),
		sendCredits: row.send_credits === null ? null : safeNumber(row.send_credits),
		label: row.label,
		redeemedBy: row.redeemed_by,
		redeemedDomainId: row.redeemed_domain_id,
		redeemedAt: row.redeemed_at,
		entitlementExpiresAt: row.entitlement_expires_at,
		revokedAt: row.revoked_at,
		createdAt: row.created_at,
	};
}

async function secretHash(secret: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
	return Buffer.from(digest).toString("hex");
}

function validSecret(secret: string): boolean {
	return /^rml_[a-zA-Z0-9_-]{43}$/u.test(secret);
}

export class LicenseRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async createBatch(createdBy: string, input: CreateLicenseBatchInput, now = new Date()): Promise<CreatedLicenseKey[]> {
		const label = input.label.trim();

		if (!label || label.length > 100) {
			throw new TypeError("License label must be from 1 to 100 characters");
		}

		if (!Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 1000) {
			throw new TypeError("License quantity must be from 1 to 1000");
		}

		if (input.kind === "storage") {
			if (
				!Number.isSafeInteger(input.storageMegabytes) ||
				input.storageMegabytes === null ||
				input.storageMegabytes < 1 ||
				input.storageMegabytes > 100_000_000
			) {
				throw new TypeError("Storage must be from 1 to 100000000 MB");
			}

			if (!Number.isSafeInteger(input.durationDays) || input.durationDays === null || input.durationDays < 1 || input.durationDays > 3650) {
				throw new TypeError("Storage duration must be from 1 to 3650 days");
			}

			if (input.sendCredits !== null) {
				throw new TypeError("Storage licenses cannot contain send credits");
			}
		} else if (input.kind === "send") {
			if (!Number.isSafeInteger(input.sendCredits) || input.sendCredits === null || input.sendCredits < 1 || input.sendCredits > 1_000_000_000) {
				throw new TypeError("Send credits must be from 1 to 1000000000");
			}

			if (input.storageMegabytes !== null || input.durationDays !== null) {
				throw new TypeError("Send licenses cannot contain storage");
			}
		} else {
			throw new TypeError("License kind is invalid");
		}

		const storageBytes = input.storageMegabytes === null ? null : input.storageMegabytes * 1_000_000;

		if (storageBytes !== null && !Number.isSafeInteger(storageBytes)) {
			throw new TypeError("Storage amount is too large");
		}

		const createdAt = now.toISOString();
		const created: CreatedLicenseKey[] = [];

		await this.#database.begin(async (transaction) => {
			for (let index = 0; index < input.quantity; index += 1) {
				const id = crypto.randomUUID();
				const key = `rml_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
				const hash = await secretHash(key);

				await transaction`
          INSERT INTO rabbitmail_license_keys (
            id, secret_hash, kind, storage_bytes, duration_days, send_credits,
            label, redeemed_by, redeemed_domain_id, redeemed_at,
            entitlement_expires_at, revoked_at, created_by, created_at
          ) VALUES (
            ${id}, ${hash}, ${input.kind}, ${storageBytes}, ${input.durationDays},
            ${input.sendCredits}, ${label}, ${null}, ${null}, ${null}, ${null},
            ${null}, ${createdBy}, ${createdAt}
          )
        `;
				created.push({
					id,
					key,
					kind: input.kind,
					storageBytes,
					durationDays: input.durationDays,
					sendCredits: input.sendCredits,
					label,
					redeemedBy: null,
					redeemedDomainId: null,
					redeemedAt: null,
					entitlementExpiresAt: null,
					revokedAt: null,
					createdAt,
				});
			}
		});

		return created;
	}

	async list(): Promise<LicenseKey[]> {
		const rows = await this.#database<LicenseRow[]>`
      SELECT id, kind, storage_bytes, duration_days, send_credits, label,
             redeemed_by, redeemed_domain_id, redeemed_at,
             entitlement_expires_at, revoked_at, created_at
      FROM rabbitmail_license_keys
      ORDER BY created_at DESC, id DESC
    `;
		return rows.map(licenseFromRow);
	}

	async revoke(id: string, now = new Date()): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_license_keys
      WHERE id = ${id} AND redeemed_at IS NULL AND revoked_at IS NULL
      LIMIT 1
    `;

		if (!rows[0]) {
			return false;
		}

		await this.#database`
      UPDATE rabbitmail_license_keys
      SET revoked_at = ${now.toISOString()}
      WHERE id = ${id} AND redeemed_at IS NULL AND revoked_at IS NULL
    `;
		return true;
	}

	async redeem(secret: string, accountId: string, now = new Date()): Promise<LicenseKey> {
		if (!validSecret(secret)) {
			throw new InvalidLicenseKeyError();
		}

		const hash = await secretHash(secret);
		const currentTime = now.toISOString();
		let redeemed: LicenseKey | null = null;

		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_account_quota_state
        SET revision = revision + 1
        WHERE account_id = ${accountId}
      `;
			const rows = await transaction<SecretLicenseRow[]>`
        SELECT id, secret_hash, kind, storage_bytes, duration_days, send_credits,
               label, redeemed_by, redeemed_domain_id, redeemed_at,
               entitlement_expires_at, revoked_at, created_at
        FROM rabbitmail_license_keys
        WHERE secret_hash = ${hash}
        LIMIT 1
      `;
			const license = rows[0];

			if (!license || license.redeemed_at || license.revoked_at) {
				throw new InvalidLicenseKeyError();
			}

			const memberships = await transaction<Array<{ domain_id: string }>>`
        SELECT domain_id FROM rabbitmail_domain_accounts
        WHERE account_id = ${accountId}
        LIMIT 1
      `;
			const domainId = memberships[0]?.domain_id ?? null;

			if (domainId) {
				await transaction`
          UPDATE rabbitmail_domain_quota_state
          SET revision = revision + 1
          WHERE domain_id = ${domainId}
        `;
			}

			const entitlementExpiresAt =
				license.kind === "storage" ? new Date(now.valueOf() + safeNumber(license.duration_days ?? 0) * 24 * 60 * 60 * 1000).toISOString() : null;

			await transaction`
        UPDATE rabbitmail_license_keys
        SET redeemed_by = ${accountId}, redeemed_domain_id = ${domainId},
            redeemed_at = ${currentTime}, entitlement_expires_at = ${entitlementExpiresAt}
        WHERE id = ${license.id} AND redeemed_at IS NULL AND revoked_at IS NULL
      `;
			const claimedRows = await transaction<
				Array<{
					redeemed_by: string | null;
					redeemed_at: string | null;
				}>
			>`
        SELECT redeemed_by, redeemed_at
        FROM rabbitmail_license_keys
        WHERE id = ${license.id}
        LIMIT 1
      `;

			if (claimedRows[0]?.redeemed_by !== accountId || claimedRows[0]?.redeemed_at !== currentTime) {
				throw new InvalidLicenseKeyError();
			}

			redeemed = licenseFromRow({
				...license,
				redeemed_by: accountId,
				redeemed_domain_id: domainId,
				redeemed_at: currentTime,
				entitlement_expires_at: entitlementExpiresAt,
			});
		});

		if (!redeemed) {
			throw new InvalidLicenseKeyError();
		}

		return redeemed;
	}

	async entitlements(accountId: string, now = new Date()): Promise<LicenseEntitlements> {
		const memberships = await this.#database<Array<{ domain_id: string }>>`
      SELECT domain_id FROM rabbitmail_domain_accounts
      WHERE account_id = ${accountId}
      LIMIT 1
    `;
		const domainId = memberships[0]?.domain_id ?? null;
		const licenses = domainId
			? await this.#database<LicenseRow[]>`
          SELECT id, kind, storage_bytes, duration_days, send_credits, label,
                 redeemed_by, redeemed_domain_id, redeemed_at,
                 entitlement_expires_at, revoked_at, created_at
          FROM rabbitmail_license_keys
          WHERE redeemed_domain_id = ${domainId} AND redeemed_at IS NOT NULL
        `
			: await this.#database<LicenseRow[]>`
          SELECT id, kind, storage_bytes, duration_days, send_credits, label,
                 redeemed_by, redeemed_domain_id, redeemed_at,
                 entitlement_expires_at, revoked_at, created_at
          FROM rabbitmail_license_keys
          WHERE redeemed_by = ${accountId} AND redeemed_domain_id IS NULL
            AND redeemed_at IS NOT NULL
        `;
		const storageGrants = licenses
			.filter(
				(license) =>
					license.kind === "storage" &&
					license.storage_bytes !== null &&
					license.entitlement_expires_at !== null &&
					license.entitlement_expires_at > now.toISOString(),
			)
			.map((license) => ({
				bytes: safeNumber(license.storage_bytes!),
				expiresAt: license.entitlement_expires_at!,
			}));
		const sendCreditsTotal = licenses
			.filter((license) => license.kind === "send" && license.send_credits !== null)
			.reduce((total, license) => total + safeNumber(license.send_credits!), 0);
		const usageRows = domainId
			? await this.#database<Array<{ amount: number | bigint | string | null }>>`
          SELECT SUM(amount) AS amount FROM rabbitmail_paid_send_usage
          WHERE domain_id = ${domainId}
        `
			: await this.#database<Array<{ amount: number | bigint | string | null }>>`
          SELECT SUM(amount) AS amount FROM rabbitmail_paid_send_usage
          WHERE account_id = ${accountId} AND domain_id IS NULL
        `;
		const sendCreditsUsed = safeNumber(usageRows[0]?.amount ?? 0);

		return {
			scope: domainId ? "domain" : "account",
			domainId,
			activeStorageBytes: storageGrants.reduce((total, grant) => total + grant.bytes, 0),
			storageGrants,
			sendCreditsTotal,
			sendCreditsUsed,
			sendCreditsRemaining: Math.max(0, sendCreditsTotal - sendCreditsUsed),
		};
	}
}
