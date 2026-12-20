import type { SQL } from "bun";
import type { RuntimeServerSettings, ServerSettingsRepository } from "../database/server-settings-repository.ts";
import { MAX_OUTGOING_RECIPIENTS } from "../mail/types.ts";

interface AmountRow {
	amount: number | bigint | string | null;
}

type StoredAmount = number | bigint | string | null;

interface ScopeRow {
	domain_id: string | null;
	storage_limit_bytes: StoredAmount;
	monthly_send_limit: StoredAmount;
	mailbox_storage_limit_bytes: StoredAmount;
	mailbox_monthly_send_limit: StoredAmount;
	mailbox_hourly_send_limit: StoredAmount;
}

interface SendReservationRow {
	recipients: number | bigint | string;
	free_reserved: number | bigint | string;
	paid_reserved: number | bigint | string;
}

interface SendAmountsRow {
	free_amount: number | bigint | string | null;
	paid_amount: number | bigint | string | null;
}

interface QuotaScope {
	domainId: string | null;
	storageLimitBytes: number;
	monthlySendLimit: number;
	mailboxStorageLimitBytes: number | null;
	mailboxMonthlySendLimit: number | null;
	mailboxHourlySendLimit: number | null;
	storageBonusBytes: number;
	sendCreditsTotal: number;
}

export class StorageQuotaExceededError extends Error {
	constructor() {
		super("Storage limit has been reached");
		this.name = "StorageQuotaExceededError";
	}
}

export class SendQuotaExceededError extends Error {
	constructor() {
		super("Monthly send limit would be exceeded by this message");
		this.name = "SendQuotaExceededError";
	}
}

export class SendRateExceededError extends SendQuotaExceededError {
	constructor(recipients?: number, hourlyLimit?: number) {
		super();
		this.message =
			recipients && hourlyLimit && recipients > hourlyLimit
				? `This message has ${recipients} recipients, above the hourly send limit of ${hourlyLimit}. Ask your administrator to raise the limit`
				: "Hourly send limit has been reached. Try again later";
		this.name = "SendRateExceededError";
	}
}

export interface QuotaServiceOptions {
	hourlySendLimit?: number;
}

export interface StorageQuotaReservation {
	complete(): Promise<void>;
	cancel(): Promise<void>;
}

export interface SendQuotaReservation {
	settle(acceptedRecipients: number): Promise<void>;
	cancel(): Promise<void>;
}

export interface StorageQuotaPolicy {
	reserveStorage(accountId: string, additionalBytes: number): Promise<StorageQuotaReservation>;
}

export interface StorageUsage {
	scope: "mailbox" | "shared";
	usedBytes: number;
	limitBytes: number;
	remainingBytes: number;
	mailboxUsedBytes: number;
}

export interface SendQuotaPolicy {
	reserveSend(accountId: string, recipients: number): Promise<SendQuotaReservation>;
}

const STORAGE_RESERVATION_MS = 15 * 60 * 1000;
const SEND_RESERVATION_MS = 60 * 60 * 1000;

function safeAmount(value: number | bigint | string | null | undefined): number {
	const amount = Number(value ?? 0);

	if (!Number.isSafeInteger(amount) || amount < 0) {
		throw new TypeError("Stored quota amount is invalid");
	}

	return amount;
}

function optionalAmount(value: StoredAmount): number | null {
	return value === null ? null : safeAmount(value);
}

function monthStart(now: Date): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export class QuotaService implements StorageQuotaPolicy, SendQuotaPolicy {
	readonly #database: SQL;
	readonly #settings: ServerSettingsRepository;
	readonly #defaults: RuntimeServerSettings;
	readonly #hourlySendLimit: number;

	constructor(database: SQL, settings: ServerSettingsRepository, defaults: RuntimeServerSettings, options: QuotaServiceOptions = {}) {
		this.#database = database;
		this.#settings = settings;
		this.#defaults = defaults;
		this.#hourlySendLimit = options.hourlySendLimit ?? 0;
	}

	async storageUsage(accountId: string, now = new Date()): Promise<StorageUsage> {
		const scope = await this.#scope(accountId, now);
		const mailboxRows = await this.#database<AmountRow[]>`
      SELECT SUM(plaintext_size) AS amount
      FROM rabbitmail_vault_objects
      WHERE owner_id = ${accountId}
    `;
		const mailboxUsedBytes = safeAmount(mailboxRows[0]?.amount);
		const sharedLimitBytes = scope.storageLimitBytes + scope.storageBonusBytes;

		if (scope.domainId) {
			const sharedRows = await this.#database<AmountRow[]>`
        SELECT SUM(object.plaintext_size) AS amount
        FROM rabbitmail_vault_objects object
        JOIN rabbitmail_domain_accounts member ON member.account_id = object.owner_id
        WHERE member.domain_id = ${scope.domainId}
      `;
			const sharedUsedBytes = safeAmount(sharedRows[0]?.amount);
			const mailboxLimit = scope.mailboxStorageLimitBytes;

			if (mailboxLimit === null || sharedLimitBytes - sharedUsedBytes <= mailboxLimit - mailboxUsedBytes) {
				return {
					scope: "shared",
					usedBytes: sharedUsedBytes,
					limitBytes: sharedLimitBytes,
					remainingBytes: Math.max(0, sharedLimitBytes - sharedUsedBytes),
					mailboxUsedBytes,
				};
			}

			return {
				scope: "mailbox",
				usedBytes: mailboxUsedBytes,
				limitBytes: mailboxLimit,
				remainingBytes: Math.max(0, mailboxLimit - mailboxUsedBytes),
				mailboxUsedBytes,
			};
		}

		return {
			scope: "mailbox",
			usedBytes: mailboxUsedBytes,
			limitBytes: sharedLimitBytes,
			remainingBytes: Math.max(0, sharedLimitBytes - mailboxUsedBytes),
			mailboxUsedBytes,
		};
	}

	async #scope(accountId: string, now: Date): Promise<QuotaScope> {
		const rows = await this.#database<ScopeRow[]>`
      SELECT member.domain_id, policy.storage_limit_bytes, policy.monthly_send_limit,
             mailbox_limit.storage_limit_bytes AS mailbox_storage_limit_bytes,
             mailbox_limit.monthly_send_limit AS mailbox_monthly_send_limit,
             mailbox_limit.hourly_send_limit AS mailbox_hourly_send_limit
      FROM rabbitmail_accounts account
      LEFT JOIN rabbitmail_domain_accounts member ON member.account_id = account.id
      LEFT JOIN rabbitmail_domain_policies policy ON policy.domain_id = member.domain_id
      LEFT JOIN rabbitmail_mailbox_limits mailbox_limit ON mailbox_limit.account_id = account.id
      WHERE account.id = ${accountId}
      LIMIT 1
    `;
		const row = rows[0];
		const mailboxStorageLimitBytes = optionalAmount(row?.mailbox_storage_limit_bytes ?? null);
		const mailboxMonthlySendLimit = optionalAmount(row?.mailbox_monthly_send_limit ?? null);
		const mailboxHourlySendLimit = optionalAmount(row?.mailbox_hourly_send_limit ?? null);
		const domainId = row?.domain_id ?? null;

		if (domainId) {
			const [storageRows, creditRows] = await Promise.all([
				this.#database<AmountRow[]>`
          SELECT SUM(storage_bytes) AS amount
          FROM rabbitmail_license_keys
          WHERE redeemed_domain_id = ${domainId}
            AND kind = 'storage'
            AND entitlement_expires_at > ${now.toISOString()}
        `,
				this.#database<AmountRow[]>`
          SELECT SUM(send_credits) AS amount
          FROM rabbitmail_license_keys
          WHERE redeemed_domain_id = ${domainId}
            AND kind = 'send'
            AND redeemed_at IS NOT NULL
        `,
			]);
			return {
				domainId,
				storageLimitBytes: safeAmount(row?.storage_limit_bytes),
				monthlySendLimit: safeAmount(row?.monthly_send_limit),
				mailboxStorageLimitBytes,
				mailboxMonthlySendLimit,
				mailboxHourlySendLimit,
				storageBonusBytes: safeAmount(storageRows[0]?.amount),
				sendCreditsTotal: safeAmount(creditRows[0]?.amount),
			};
		}

		const settings = await this.#settings.get(this.#defaults);
		const [storageRows, creditRows] = await Promise.all([
			this.#database<AmountRow[]>`
        SELECT SUM(storage_bytes) AS amount
        FROM rabbitmail_license_keys
        WHERE redeemed_by = ${accountId}
          AND redeemed_domain_id IS NULL
          AND kind = 'storage'
          AND entitlement_expires_at > ${now.toISOString()}
      `,
			this.#database<AmountRow[]>`
        SELECT SUM(send_credits) AS amount
        FROM rabbitmail_license_keys
        WHERE redeemed_by = ${accountId}
          AND redeemed_domain_id IS NULL
          AND kind = 'send'
          AND redeemed_at IS NOT NULL
      `,
		]);
		return {
			domainId: null,
			storageLimitBytes: mailboxStorageLimitBytes ?? settings.defaultStorageLimitBytes,
			monthlySendLimit: mailboxMonthlySendLimit ?? settings.freeMonthlySendLimit,
			mailboxStorageLimitBytes: null,
			mailboxMonthlySendLimit: null,
			mailboxHourlySendLimit,
			storageBonusBytes: safeAmount(storageRows[0]?.amount),
			sendCreditsTotal: safeAmount(creditRows[0]?.amount),
		};
	}

	async reserveStorage(accountId: string, additionalBytes: number, now = new Date()): Promise<StorageQuotaReservation> {
		if (!Number.isSafeInteger(additionalBytes)) {
			throw new TypeError("Storage reservation size is invalid");
		}

		if (additionalBytes <= 0) {
			return {
				complete: async () => undefined,
				cancel: async () => undefined,
			};
		}

		const scope = await this.#scope(accountId, now);
		const reservationId = crypto.randomUUID();
		const currentTime = now.toISOString();
		const expiresAt = new Date(now.valueOf() + STORAGE_RESERVATION_MS).toISOString();

		await this.#database.begin(async (transaction) => {
			if (scope.domainId) {
				await transaction`
          UPDATE rabbitmail_domain_quota_state
          SET revision = revision + 1
          WHERE domain_id = ${scope.domainId}
        `;
				await transaction`
          DELETE FROM rabbitmail_storage_reservations
          WHERE expires_at <= ${currentTime}
            AND account_id IN (
              SELECT account_id FROM rabbitmail_domain_accounts
              WHERE domain_id = ${scope.domainId}
            )
        `;
			} else {
				await transaction`
          UPDATE rabbitmail_account_quota_state
          SET revision = revision + 1
          WHERE account_id = ${accountId}
        `;
				await transaction`
          DELETE FROM rabbitmail_storage_reservations
          WHERE account_id = ${accountId} AND expires_at <= ${currentTime}
        `;
			}

			const storedRows = scope.domainId
				? await transaction<AmountRow[]>`
            SELECT SUM(object.plaintext_size) AS amount
            FROM rabbitmail_vault_objects object
            JOIN rabbitmail_domain_accounts member ON member.account_id = object.owner_id
            WHERE member.domain_id = ${scope.domainId}
          `
				: await transaction<AmountRow[]>`
            SELECT SUM(plaintext_size) AS amount
            FROM rabbitmail_vault_objects
            WHERE owner_id = ${accountId}
          `;
			const reservedRows = scope.domainId
				? await transaction<AmountRow[]>`
            SELECT SUM(reservation.reserved_bytes) AS amount
            FROM rabbitmail_storage_reservations reservation
            JOIN rabbitmail_domain_accounts member ON member.account_id = reservation.account_id
            WHERE member.domain_id = ${scope.domainId}
          `
				: await transaction<AmountRow[]>`
            SELECT SUM(reserved_bytes) AS amount
            FROM rabbitmail_storage_reservations
            WHERE account_id = ${accountId}
          `;
			const used = safeAmount(storedRows[0]?.amount);
			const reserved = safeAmount(reservedRows[0]?.amount);

			if (used + reserved + additionalBytes > scope.storageLimitBytes + scope.storageBonusBytes) {
				throw new StorageQuotaExceededError();
			}

			if (scope.domainId && scope.mailboxStorageLimitBytes !== null) {
				const [mailboxStoredRows, mailboxReservedRows] = await Promise.all([
					transaction<AmountRow[]>`
            SELECT SUM(plaintext_size) AS amount
            FROM rabbitmail_vault_objects
            WHERE owner_id = ${accountId}
          `,
					transaction<AmountRow[]>`
            SELECT SUM(reserved_bytes) AS amount
            FROM rabbitmail_storage_reservations
            WHERE account_id = ${accountId}
          `,
				]);
				const mailboxUsed = safeAmount(mailboxStoredRows[0]?.amount);
				const mailboxReserved = safeAmount(mailboxReservedRows[0]?.amount);

				if (mailboxUsed + mailboxReserved + additionalBytes > scope.mailboxStorageLimitBytes) {
					throw new StorageQuotaExceededError();
				}
			}

			await transaction`
        INSERT INTO rabbitmail_storage_reservations (
          id, account_id, reserved_bytes, expires_at, created_at
        ) VALUES (
          ${reservationId}, ${accountId}, ${additionalBytes}, ${expiresAt}, ${currentTime}
        )
      `;
		});

		const release = async () => {
			await this.#database`
        DELETE FROM rabbitmail_storage_reservations
        WHERE id = ${reservationId} AND account_id = ${accountId}
      `;
		};

		return { complete: release, cancel: release };
	}

	async reserveSend(accountId: string, recipients: number, now = new Date()): Promise<SendQuotaReservation> {
		if (!Number.isSafeInteger(recipients) || recipients < 1 || recipients > MAX_OUTGOING_RECIPIENTS) {
			throw new TypeError("Send reservation recipient count is invalid");
		}

		const scope = await this.#scope(accountId, now);
		const reservationId = crypto.randomUUID();
		const currentTime = now.toISOString();
		const expiresAt = new Date(now.valueOf() + SEND_RESERVATION_MS).toISOString();

		await this.#database.begin(async (transaction) => {
			if (scope.domainId) {
				await transaction`
          UPDATE rabbitmail_domain_quota_state
          SET revision = revision + 1
          WHERE domain_id = ${scope.domainId}
        `;
				await transaction`
          DELETE FROM rabbitmail_send_reservations
          WHERE expires_at <= ${currentTime}
            AND account_id IN (
              SELECT account_id FROM rabbitmail_domain_accounts
              WHERE domain_id = ${scope.domainId}
            )
        `;
			} else {
				await transaction`
          UPDATE rabbitmail_account_quota_state
          SET revision = revision + 1
          WHERE account_id = ${accountId}
        `;
				await transaction`
          DELETE FROM rabbitmail_send_reservations
          WHERE account_id = ${accountId} AND expires_at <= ${currentTime}
        `;
			}

			const hourlySendLimit = scope.mailboxHourlySendLimit ?? (await this.#settings.get(this.#defaults)).hourlySendLimit ?? this.#hourlySendLimit;

			if (hourlySendLimit > 0) {
				const hourAgo = new Date(now.valueOf() - 60 * 60 * 1000).toISOString();
				const [recentRows, pendingRows] = await Promise.all([
					transaction<AmountRow[]>`
            SELECT SUM(accepted_recipients) AS amount
            FROM rabbitmail_mail_send_events
            WHERE account_id = ${accountId} AND created_at > ${hourAgo}
          `,
					transaction<AmountRow[]>`
            SELECT SUM(recipients) AS amount
            FROM rabbitmail_send_reservations
            WHERE account_id = ${accountId}
          `,
				]);
				const recent = safeAmount(recentRows[0]?.amount) + safeAmount(pendingRows[0]?.amount);

				if (recent + recipients > hourlySendLimit) {
					throw new SendRateExceededError(recipients, hourlySendLimit);
				}
			}

			const sentRows = scope.domainId
				? await transaction<AmountRow[]>`
            SELECT SUM(event.accepted_recipients - COALESCE(paid.amount, 0)) AS amount
            FROM rabbitmail_mail_send_events event
            JOIN rabbitmail_domain_accounts member ON member.account_id = event.account_id
            LEFT JOIN rabbitmail_paid_send_usage paid ON paid.event_id = event.id
            WHERE member.domain_id = ${scope.domainId}
              AND event.created_at >= ${monthStart(now)}
          `
				: await transaction<AmountRow[]>`
            SELECT SUM(event.accepted_recipients - COALESCE(paid.amount, 0)) AS amount
            FROM rabbitmail_mail_send_events event
            LEFT JOIN rabbitmail_paid_send_usage paid ON paid.event_id = event.id
            WHERE event.account_id = ${accountId} AND event.created_at >= ${monthStart(now)}
          `;
			const reservedRows = scope.domainId
				? await transaction<SendAmountsRow[]>`
            SELECT SUM(reservation.free_reserved) AS free_amount,
                   SUM(reservation.paid_reserved) AS paid_amount
            FROM rabbitmail_send_reservations reservation
            JOIN rabbitmail_domain_accounts member ON member.account_id = reservation.account_id
            WHERE member.domain_id = ${scope.domainId}
          `
				: await transaction<SendAmountsRow[]>`
            SELECT SUM(free_reserved) AS free_amount, SUM(paid_reserved) AS paid_amount
            FROM rabbitmail_send_reservations
            WHERE account_id = ${accountId}
          `;
			const usedFree = safeAmount(sentRows[0]?.amount);
			const reservedFree = safeAmount(reservedRows[0]?.free_amount);
			const reservedPaid = safeAmount(reservedRows[0]?.paid_amount);
			let freeAvailable = Math.max(0, scope.monthlySendLimit - usedFree - reservedFree);

			if (scope.domainId && scope.mailboxMonthlySendLimit !== null) {
				const [mailboxSentRows, mailboxReservedRows] = await Promise.all([
					transaction<AmountRow[]>`
            SELECT SUM(event.accepted_recipients - COALESCE(paid.amount, 0)) AS amount
            FROM rabbitmail_mail_send_events event
            LEFT JOIN rabbitmail_paid_send_usage paid ON paid.event_id = event.id
            WHERE event.account_id = ${accountId} AND event.created_at >= ${monthStart(now)}
          `,
					transaction<AmountRow[]>`
            SELECT SUM(free_reserved) AS amount
            FROM rabbitmail_send_reservations
            WHERE account_id = ${accountId}
          `,
				]);
				const mailboxUsed = safeAmount(mailboxSentRows[0]?.amount);
				const mailboxReserved = safeAmount(mailboxReservedRows[0]?.amount);
				freeAvailable = Math.min(freeAvailable, Math.max(0, scope.mailboxMonthlySendLimit - mailboxUsed - mailboxReserved));
			}

			const freeReserved = Math.min(recipients, freeAvailable);
			const paidReserved = recipients - freeReserved;
			const paidUsageRows = scope.domainId
				? await transaction<AmountRow[]>`
            SELECT SUM(amount) AS amount
            FROM rabbitmail_paid_send_usage
            WHERE domain_id = ${scope.domainId}
          `
				: await transaction<AmountRow[]>`
            SELECT SUM(amount) AS amount
            FROM rabbitmail_paid_send_usage
            WHERE account_id = ${accountId} AND domain_id IS NULL
          `;
			const usedPaid = safeAmount(paidUsageRows[0]?.amount);
			const paidAvailable = Math.max(0, scope.sendCreditsTotal - usedPaid - reservedPaid);

			if (paidReserved > paidAvailable) {
				throw new SendQuotaExceededError();
			}

			await transaction`
        INSERT INTO rabbitmail_send_reservations (
          id, account_id, recipients, free_reserved, paid_reserved, expires_at, created_at
        ) VALUES (
          ${reservationId}, ${accountId}, ${recipients}, ${freeReserved},
          ${paidReserved}, ${expiresAt}, ${currentTime}
        )
      `;
		});

		const settle = async (acceptedRecipients: number) => {
			if (!Number.isSafeInteger(acceptedRecipients) || acceptedRecipients < 0) {
				throw new TypeError("Accepted recipient count is invalid");
			}

			await this.#database.begin(async (transaction) => {
				if (scope.domainId) {
					await transaction`
            UPDATE rabbitmail_domain_quota_state
            SET revision = revision + 1
            WHERE domain_id = ${scope.domainId}
          `;
				} else {
					await transaction`
            UPDATE rabbitmail_account_quota_state
            SET revision = revision + 1
            WHERE account_id = ${accountId}
          `;
				}

				const rows = await transaction<SendReservationRow[]>`
          SELECT recipients, free_reserved, paid_reserved
          FROM rabbitmail_send_reservations
          WHERE id = ${reservationId} AND account_id = ${accountId}
          LIMIT 1
        `;
				const reservation = rows[0];

				if (!reservation) {
					throw new Error("Send quota reservation was not found");
				}

				if (acceptedRecipients > safeAmount(reservation.recipients)) {
					throw new TypeError("Accepted recipient count exceeds the reservation");
				}

				if (acceptedRecipients > 0) {
					const eventId = crypto.randomUUID();
					const acceptedPaid = Math.max(0, acceptedRecipients - safeAmount(reservation.free_reserved));
					await transaction`
            INSERT INTO rabbitmail_mail_send_events (
              id, account_id, accepted_recipients, created_at
            ) VALUES (
              ${eventId}, ${accountId}, ${acceptedRecipients}, ${new Date().toISOString()}
            )
          `;
					if (acceptedPaid > 0) {
						await transaction`
              INSERT INTO rabbitmail_paid_send_usage (
                event_id, account_id, domain_id, amount, created_at
              ) VALUES (
                ${eventId}, ${accountId}, ${scope.domainId}, ${acceptedPaid},
                ${new Date().toISOString()}
              )
            `;
					}
				}

				await transaction`
          DELETE FROM rabbitmail_send_reservations
          WHERE id = ${reservationId} AND account_id = ${accountId}
        `;
			});
		};

		return {
			settle,
			cancel: () => settle(0),
		};
	}
}
