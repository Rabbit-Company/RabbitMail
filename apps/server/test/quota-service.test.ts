import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { QuotaService, SendQuotaExceededError, SendRateExceededError, StorageQuotaExceededError } from "../src/services/quota-service.ts";

describe("quota reservations", () => {
	let database: SQL;
	let accountId: string;
	let quota: QuotaService;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const vault = await createVault("quota test master password");
		const account = await new AccountRepository(database).create({
			email: "quota@example.com",
			authenticationPassword: "quota test authentication password",
			vaultRegistration: vault.registration,
		});
		accountId = account.id;
		const settings = new ServerSettingsRepository(database);
		await settings.update({
			defaultStorageLimitBytes: 1024 * 1024,
			freeMonthlySendLimit: 2,
			registrationRequiresInvite: false,
		});
		quota = new QuotaService(database, settings, {
			defaultStorageLimitBytes: 1024 * 1024,
			freeMonthlySendLimit: 2,
			registrationRequiresInvite: false,
		});
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("counts active storage reservations before accepting concurrent work", async () => {
		const first = await quota.reserveStorage(accountId, 700_000);

		await expect(quota.reserveStorage(accountId, 400_000)).rejects.toBeInstanceOf(StorageQuotaExceededError);

		await first.cancel();
		const replacement = await quota.reserveStorage(accountId, 400_000);
		await replacement.complete();

		const rows = await database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_storage_reservations
    `;
		expect(rows).toHaveLength(0);
	});

	test("releases rejected recipient reservations without consuming the monthly limit", async () => {
		const first = await quota.reserveSend(accountId, 2);

		await expect(quota.reserveSend(accountId, 1)).rejects.toBeInstanceOf(SendQuotaExceededError);

		await first.settle(1);
		const second = await quota.reserveSend(accountId, 1);
		await second.settle(1);
		const events = await database<Array<{ accepted_recipients: number }>>`
      SELECT accepted_recipients
      FROM rabbitmail_mail_send_events
      WHERE account_id = ${accountId}
    `;

		expect(events.reduce((total, row) => total + Number(row.accepted_recipients), 0)).toBe(2);
	});

	test("shares domain storage and send limits across mailbox accounts", async () => {
		const administrators = new AdministratorRepository(database);
		const administrator = await administrators.bootstrap();
		const domain = await new DomainRepository(database).create(administrator!.administrator.id, "example.com", {
			maxAccounts: 5,
			storageLimitBytes: 1000,
			monthlySendLimit: 2,
		});
		const secondVault = await createVault("second quota master password");
		const second = await new AccountRepository(database).create({
			email: "second@example.com",
			authenticationPassword: "second quota authentication password",
			vaultRegistration: secondVault.registration,
		});
		const now = new Date().toISOString();
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${accountId}, ${accountId}, ${now})
    `;
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${second.id}, ${accountId}, ${now})
    `;

		const storage = await quota.reserveStorage(accountId, 700);
		await expect(quota.reserveStorage(second.id, 400)).rejects.toBeInstanceOf(StorageQuotaExceededError);
		await storage.cancel();

		const sends = await quota.reserveSend(accountId, 2);
		await expect(quota.reserveSend(second.id, 1)).rejects.toBeInstanceOf(SendQuotaExceededError);
		await sends.cancel();
	});

	test("enforces mailbox limits within the shared domain limits", async () => {
		const administrators = new AdministratorRepository(database);
		const administrator = await administrators.bootstrap();
		const domain = await new DomainRepository(database).create(administrator!.administrator.id, "example.com", {
			maxAccounts: 5,
			storageLimitBytes: 1000,
			monthlySendLimit: 10,
		});
		const secondVault = await createVault("limited mailbox master password");
		const second = await new AccountRepository(database).create({
			email: "limited@example.com",
			authenticationPassword: "limited mailbox authentication password",
			vaultRegistration: secondVault.registration,
		});
		const now = new Date().toISOString();
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${accountId}, ${accountId}, ${now})
    `;
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${second.id}, ${accountId}, ${now})
    `;
		await database`
      INSERT INTO rabbitmail_mailbox_limits (
        account_id, storage_limit_bytes, monthly_send_limit, hourly_send_limit, updated_at
      ) VALUES (${second.id}, 300, 1, ${null}, ${now})
    `;
		expect(await quota.storageUsage(second.id)).toMatchObject({ scope: "mailbox", usedBytes: 0, limitBytes: 300, remainingBytes: 300 });

		await expect(quota.reserveStorage(second.id, 301)).rejects.toBeInstanceOf(StorageQuotaExceededError);
		const storage = await quota.reserveStorage(second.id, 300);
		await storage.cancel();

		await expect(quota.reserveSend(second.id, 2)).rejects.toBeInstanceOf(SendQuotaExceededError);
		const send = await quota.reserveSend(second.id, 1);
		await send.cancel();
	});

	test("applies mailbox limits to an account outside any domain", async () => {
		const now = new Date().toISOString();
		await database`
      INSERT INTO rabbitmail_mailbox_limits (
        account_id, storage_limit_bytes, monthly_send_limit, hourly_send_limit, updated_at
      ) VALUES (${accountId}, 200, 4, ${null}, ${now})
    `;

		await expect(quota.reserveStorage(accountId, 201)).rejects.toBeInstanceOf(StorageQuotaExceededError);
		await (await quota.reserveStorage(accountId, 200)).cancel();
		await expect(quota.reserveSend(accountId, 5)).rejects.toBeInstanceOf(SendQuotaExceededError);
		await (await quota.reserveSend(accountId, 4)).cancel();
	});

	test("prefers the mailbox hourly send rate over the server rate", async () => {
		const now = new Date().toISOString();
		await database`
      INSERT INTO rabbitmail_mailbox_limits (
        account_id, storage_limit_bytes, monthly_send_limit, hourly_send_limit, updated_at
      ) VALUES (${accountId}, ${null}, 1000, 3, ${now})
    `;

		const first = await quota.reserveSend(accountId, 3);
		await first.settle(3);

		await expect(quota.reserveSend(accountId, 1)).rejects.toBeInstanceOf(SendRateExceededError);
	});

	test("uses permanent send credits only after the monthly free limit", async () => {
		const administrator = await new AdministratorRepository(database).bootstrap();
		const licenses = new LicenseRepository(database);
		const [created] = await licenses.createBatch(administrator!.administrator.id, {
			kind: "send",
			storageMegabytes: null,
			durationDays: null,
			sendCredits: 5,
			quantity: 1,
			label: "Five sends",
		});
		await licenses.redeem(created!.key, accountId);

		const first = await quota.reserveSend(accountId, 3);
		await first.settle(3);
		const firstEntitlements = await licenses.entitlements(accountId);
		expect(firstEntitlements.sendCreditsRemaining).toBe(4);

		const second = await quota.reserveSend(accountId, 4);
		await second.settle(4);
		const exhausted = await licenses.entitlements(accountId);
		expect(exhausted.sendCreditsRemaining).toBe(0);
		await expect(quota.reserveSend(accountId, 1)).rejects.toBeInstanceOf(SendQuotaExceededError);
	});

	test("adds storage capacity only for the licensed duration", async () => {
		const administrator = await new AdministratorRepository(database).bootstrap();
		const licenses = new LicenseRepository(database);
		const redeemedAt = new Date("2026-01-01T00:00:00.000Z");
		const [created] = await licenses.createBatch(
			administrator!.administrator.id,
			{
				kind: "storage",
				storageMegabytes: 1,
				durationDays: 30,
				sendCredits: null,
				quantity: 1,
				label: "One megabyte",
			},
			redeemedAt,
		);
		await licenses.redeem(created!.key, accountId, redeemedAt);

		const active = await quota.reserveStorage(accountId, 1_500_000, redeemedAt);
		await active.cancel();
		await expect(quota.reserveStorage(accountId, 1_500_000, new Date("2026-02-01T00:00:00.000Z"))).rejects.toBeInstanceOf(StorageQuotaExceededError);
	});

	test("limits how many recipients one account can send to within an hour", async () => {
		const settings = new ServerSettingsRepository(database);
		await settings.update({
			defaultStorageLimitBytes: 1024 * 1024,
			freeMonthlySendLimit: 1000,
			registrationRequiresInvite: false,
		});
		const limited = new QuotaService(
			database,
			settings,
			{
				defaultStorageLimitBytes: 1024 * 1024,
				freeMonthlySendLimit: 1000,
				registrationRequiresInvite: false,
			},
			{ hourlySendLimit: 5 },
		);
		const start = new Date();
		const first = await limited.reserveSend(accountId, 3, start);
		await first.settle(3);
		const pending = await limited.reserveSend(accountId, 2, start);

		await expect(limited.reserveSend(accountId, 1, start)).rejects.toBeInstanceOf(SendRateExceededError);
		await pending.cancel();
		const refused = await limited.reserveSend(accountId, 2, start);
		await refused.settle(0);

		await (await limited.reserveSend(accountId, 2, start)).settle(2);
		await expect(limited.reserveSend(accountId, 1, new Date(start.valueOf() + 59 * 60 * 1000))).rejects.toBeInstanceOf(SendQuotaExceededError);
		await (await limited.reserveSend(accountId, 5, new Date(start.valueOf() + 61 * 60 * 1000))).settle(5);
	});

	test("reserves and records a 500 recipient send when allowances permit it", async () => {
		const settings = new ServerSettingsRepository(database);
		await settings.update({
			defaultStorageLimitBytes: 1024 * 1024,
			freeMonthlySendLimit: 500,
			registrationRequiresInvite: false,
			hourlySendLimit: 500,
		});
		const largeSendQuota = new QuotaService(database, settings, {
			defaultStorageLimitBytes: 1024 * 1024,
			freeMonthlySendLimit: 500,
			registrationRequiresInvite: false,
		});
		await (await largeSendQuota.reserveSend(accountId, 500)).settle(500);
		const rows = await database<{ accepted_recipients: number }[]>`
			SELECT accepted_recipients FROM rabbitmail_mail_send_events WHERE account_id = ${accountId}
		`;
		expect(Number(rows[0]?.accepted_recipients)).toBe(500);
	});
});
