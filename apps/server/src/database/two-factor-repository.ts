import type { SQL } from "bun";
import { generateTOTP, generateTOTPSecret, generateTOTPURI } from "@rabbit-company/totp";
import type { SecretCipher } from "../auth/secret-cipher.ts";

interface TwoFactorRow {
	secret_envelope: string;
	confirmed_at: string | null;
	last_used_step: number | string;
	failed_attempts: number | string;
	locked_until: string | null;
}

export interface TwoFactorStatus {
	enabled: boolean;
	recoveryCodesLeft: number;
}

export interface TwoFactorEnrollment {
	secret: string;
	uri: string;
}

export type TwoFactorCheck = "accepted" | "rejected" | "locked";

export const TWO_FACTOR_ISSUER = "RabbitMail";
export const RECOVERY_CODE_COUNT = 10;
const TIME_STEP_SECONDS = 30;
const ACCEPTED_DRIFT_STEPS = 1;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export class TwoFactorAlreadyEnabledError extends Error {
	constructor() {
		super("Two-factor sign-in is already turned on");
	}
}

export class TwoFactorNotPendingError extends Error {
	constructor() {
		super("Start two-factor setup again");
	}
}

interface TwoFactorTables {
	secrets: string;
	codes: string;
	owner: string;
	context: string;
}

const ADMINISTRATOR_TABLES: TwoFactorTables = {
	secrets: "rabbitmail_administrator_two_factor",
	codes: "rabbitmail_administrator_recovery_codes",
	owner: "administrator_id",
	context: "administrator-totp",
};

const ACCOUNT_TABLES: TwoFactorTables = {
	secrets: "rabbitmail_account_two_factor",
	codes: "rabbitmail_account_recovery_codes",
	owner: "account_id",
	context: "account-totp",
};

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Buffer.from(digest).toString("hex");
}

function timingSafeEqual(left: string, right: string): boolean {
	if (left.length !== right.length) {
		return false;
	}

	let difference = 0;

	for (let index = 0; index < left.length; index += 1) {
		difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
	}

	return difference === 0;
}

function recoveryCode(): string {
	const limit = 256 - (256 % RECOVERY_ALPHABET.length);
	const characters: string[] = [];

	while (characters.length < 12) {
		for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
			if (byte < limit && characters.length < 12) {
				characters.push(RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length] as string);
			}
		}
	}

	return [0, 4, 8].map((start) => characters.slice(start, start + 4).join("")).join("-");
}

function normalizeRecoveryCode(value: string): string | null {
	const compact = value.trim().toLowerCase().replace(/[\s-]/gu, "");
	return /^[a-z0-9]{12}$/u.test(compact) ? [0, 4, 8].map((start) => compact.slice(start, start + 4)).join("-") : null;
}

export class TwoFactorRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;
	readonly #tables: TwoFactorTables;

	constructor(database: SQL, cipher: SecretCipher, tables: TwoFactorTables) {
		this.#database = database;
		this.#cipher = cipher;
		this.#tables = tables;
	}

	async #row(ownerId: string): Promise<TwoFactorRow | null> {
		const rows = await this.#database<TwoFactorRow[]>`
      SELECT secret_envelope, confirmed_at, last_used_step, failed_attempts, locked_until
      FROM ${this.#database(this.#tables.secrets)}
      WHERE ${this.#database(this.#tables.owner)} = ${ownerId}
      LIMIT 1
    `;
		return rows[0] ?? null;
	}

	async #secret(ownerId: string, row: TwoFactorRow): Promise<string> {
		const plaintext = await this.#cipher.decrypt(`${this.#tables.context}:${ownerId}`, Buffer.from(row.secret_envelope, "base64"));
		return new TextDecoder().decode(plaintext);
	}

	async enabled(ownerId: string): Promise<boolean> {
		const row = await this.#row(ownerId);
		return Boolean(row?.confirmed_at);
	}

	async status(ownerId: string): Promise<TwoFactorStatus> {
		const row = await this.#row(ownerId);

		if (!row?.confirmed_at) {
			return { enabled: false, recoveryCodesLeft: 0 };
		}

		const rows = await this.#database<Array<{ remaining: number | string }>>`
      SELECT COUNT(*) AS remaining
      FROM ${this.#database(this.#tables.codes)}
      WHERE ${this.#database(this.#tables.owner)} = ${ownerId} AND used_at IS NULL
    `;
		return { enabled: true, recoveryCodesLeft: Number(rows[0]?.remaining ?? 0) };
	}

	async begin(ownerId: string, accountName: string, now = new Date()): Promise<TwoFactorEnrollment> {
		const existing = await this.#row(ownerId);

		if (existing?.confirmed_at) {
			throw new TwoFactorAlreadyEnabledError();
		}

		const secret = generateTOTPSecret(32);
		const envelope = Buffer.from(await this.#cipher.encrypt(`${this.#tables.context}:${ownerId}`, new TextEncoder().encode(secret))).toString("base64");
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM ${transaction(this.#tables.secrets)}
        WHERE ${transaction(this.#tables.owner)} = ${ownerId}
      `;
			await transaction`
        INSERT INTO ${transaction(this.#tables.secrets)} (
          ${transaction(this.#tables.owner)}, secret_envelope, confirmed_at, last_used_step,
          failed_attempts, locked_until, claim, created_at
        ) VALUES (
          ${ownerId}, ${envelope}, ${null}, ${0}, ${0}, ${null}, ${null}, ${createdAt}
        )
      `;
		});

		return {
			secret,
			uri: generateTOTPURI({ issuer: TWO_FACTOR_ISSUER, accountName, secret }),
		};
	}

	async confirm(ownerId: string, code: string, now = new Date()): Promise<string[] | null> {
		const row = await this.#row(ownerId);

		if (!row || row.confirmed_at) {
			throw new TwoFactorNotPendingError();
		}

		if (!(await this.#claimCode(ownerId, row, code, now))) {
			return null;
		}

		const codes = await this.#replaceRecoveryCodes(ownerId, now);

		await this.#database`
      UPDATE ${this.#database(this.#tables.secrets)}
      SET confirmed_at = ${now.toISOString()}
      WHERE ${this.#database(this.#tables.owner)} = ${ownerId}
    `;
		return codes;
	}

	async regenerateRecoveryCodes(ownerId: string, now = new Date()): Promise<string[]> {
		return await this.#replaceRecoveryCodes(ownerId, now);
	}

	async disable(ownerId: string): Promise<void> {
		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM ${transaction(this.#tables.codes)}
        WHERE ${transaction(this.#tables.owner)} = ${ownerId}
      `;
			await transaction`
        DELETE FROM ${transaction(this.#tables.secrets)}
        WHERE ${transaction(this.#tables.owner)} = ${ownerId}
      `;
		});
	}

	async verify(ownerId: string, code: string, now = new Date()): Promise<TwoFactorCheck> {
		const row = await this.#row(ownerId);

		if (!row?.confirmed_at) {
			return "rejected";
		}

		const claimed = await this.#database`
      UPDATE ${this.#database(this.#tables.secrets)}
      SET locked_until = CASE WHEN failed_attempts + 1 >= ${MAX_FAILED_ATTEMPTS} THEN ${new Date(now.valueOf() + LOCK_DURATION_MS).toISOString()} ELSE NULL END,
          failed_attempts = CASE WHEN failed_attempts + 1 >= ${MAX_FAILED_ATTEMPTS} THEN 0 ELSE failed_attempts + 1 END
      WHERE ${this.#database(this.#tables.owner)} = ${ownerId}
        AND (locked_until IS NULL OR locked_until <= ${now.toISOString()})
    `;

		if (claimed.count === 0) {
			return "locked";
		}

		const accepted = /^\s*\d{6}\s*$/u.test(code) ? await this.#claimCode(ownerId, row, code, now) : await this.#claimRecoveryCode(ownerId, code, now);

		if (accepted) {
			await this.#database`
        UPDATE ${this.#database(this.#tables.secrets)}
        SET failed_attempts = ${0}, locked_until = ${null}
        WHERE ${this.#database(this.#tables.owner)} = ${ownerId}
      `;
			return "accepted";
		}

		const after = await this.#row(ownerId);
		return after?.locked_until && new Date(after.locked_until).valueOf() > now.valueOf() ? "locked" : "rejected";
	}

	async #claimCode(ownerId: string, row: TwoFactorRow, value: string, now: Date): Promise<boolean> {
		const code = value.trim();

		if (!/^\d{6}$/u.test(code)) {
			return false;
		}

		const secret = await this.#secret(ownerId, row);
		const currentStep = Math.floor(now.valueOf() / 1000 / TIME_STEP_SECONDS);
		let matchedStep: number | null = null;

		for (let offset = -ACCEPTED_DRIFT_STEPS; offset <= ACCEPTED_DRIFT_STEPS; offset += 1) {
			const step = currentStep + offset;
			const expected = await generateTOTP(secret, {
				timestamp: step * TIME_STEP_SECONDS * 1000,
				timeStep: TIME_STEP_SECONDS,
			});

			if (timingSafeEqual(expected, code) && matchedStep === null) {
				matchedStep = step;
			}
		}

		if (matchedStep === null || matchedStep <= Number(row.last_used_step)) {
			return false;
		}

		const claim = crypto.randomUUID();

		await this.#database`
      UPDATE ${this.#database(this.#tables.secrets)}
      SET last_used_step = ${matchedStep}, claim = ${claim}
      WHERE ${this.#database(this.#tables.owner)} = ${ownerId} AND last_used_step < ${matchedStep}
    `;
		const rows = await this.#database<Array<{ claim: string | null }>>`
      SELECT claim FROM ${this.#database(this.#tables.secrets)}
      WHERE ${this.#database(this.#tables.owner)} = ${ownerId}
      LIMIT 1
    `;
		return rows[0]?.claim === claim;
	}

	async #claimRecoveryCode(ownerId: string, value: string, now: Date): Promise<boolean> {
		const code = normalizeRecoveryCode(value);

		if (!code) {
			return false;
		}

		const hash = await sha256(code);
		const claim = crypto.randomUUID();

		await this.#database`
      UPDATE ${this.#database(this.#tables.codes)}
      SET used_at = ${now.toISOString()}, claim = ${claim}
      WHERE code_hash = ${hash} AND ${this.#database(this.#tables.owner)} = ${ownerId} AND used_at IS NULL
    `;
		const rows = await this.#database<Array<{ claim: string | null }>>`
      SELECT claim FROM ${this.#database(this.#tables.codes)}
      WHERE code_hash = ${hash} AND ${this.#database(this.#tables.owner)} = ${ownerId}
      LIMIT 1
    `;
		return rows[0]?.claim === claim;
	}

	async #replaceRecoveryCodes(ownerId: string, now: Date): Promise<string[]> {
		const codes = Array.from({ length: RECOVERY_CODE_COUNT }, recoveryCode);
		const hashes = await Promise.all(codes.map(sha256));
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM ${transaction(this.#tables.codes)}
        WHERE ${transaction(this.#tables.owner)} = ${ownerId}
      `;

			for (const hash of hashes) {
				await transaction`
          INSERT INTO ${transaction(this.#tables.codes)} (
            code_hash, ${transaction(this.#tables.owner)}, used_at, claim, created_at
          ) VALUES (${hash}, ${ownerId}, ${null}, ${null}, ${createdAt})
        `;
			}
		});

		return codes;
	}
}

export class AdministratorTwoFactorRepository extends TwoFactorRepository {
	constructor(database: SQL, cipher: SecretCipher) {
		super(database, cipher, ADMINISTRATOR_TABLES);
	}
}

export class AccountTwoFactorRepository extends TwoFactorRepository {
	constructor(database: SQL, cipher: SecretCipher) {
		super(database, cipher, ACCOUNT_TABLES);
	}
}
