import { afterEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase, MIGRATIONS } from "../src/database/database.ts";
import { DkimKeyRepository } from "../src/database/dkim-key-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";

describe("DKIM selector transition", () => {
	let database: SQL;

	afterEach(async () => {
		if (database) await database.close({ timeout: 0 });
	});

	test("new domains sign with default", async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domain = await new DomainRepository(database).create(administrator!.administrator.id, "example.com", {
			maxAccounts: 1,
			storageLimitBytes: 1024,
			monthlySendLimit: 1,
		});
		const keys = new DkimKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));

		expect((await keys.ensure(domain.id)).selector).toBe("default");
		expect((await keys.signingKey(domain.id))?.selector).toBe("default");
	});

	test("migrates an existing key and keeps its old selector for DNS", async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(
			database,
			MIGRATIONS.filter((migration) => migration.version < 18),
		);
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domain = await new DomainRepository(database).create(administrator!.administrator.id, "example.com", {
			maxAccounts: 1,
			storageLimitBytes: 1024,
			monthlySendLimit: 1,
		});
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		const privateKey = "existing private key";
		const encrypted = await cipher.encrypt(`dkim:${domain.id}:rm202610`, new TextEncoder().encode(privateKey));
		await database`
      INSERT INTO rabbitmail_domain_dkim_keys (domain_id, selector, public_key, encrypted_private_key, created_at)
      VALUES (${domain.id}, ${"rm202610"}, ${"PUBLICKEY"}, ${Buffer.from(encrypted).toString("base64url")}, ${new Date().toISOString()})
    `;
		await initializeDatabase(database);
		const keys = new DkimKeyRepository(database, cipher);

		expect(await keys.ensure(domain.id)).toEqual({ selector: "default", legacySelector: "rm202610", publicKey: "PUBLICKEY" });
		expect(await keys.signingKey(domain.id)).toEqual({ selector: "default", privateKey });
		expect(await keys.ensure(domain.id)).toEqual({ selector: "default", legacySelector: "rm202610", publicKey: "PUBLICKEY" });
	});
});
