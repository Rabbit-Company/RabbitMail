import { describe, expect, test } from "bun:test";
import { MIGRATIONS, appliedSchemaVersions, createDatabase, initializeDatabase } from "../src/database/database.ts";

const versions = MIGRATIONS.map((migration) => migration.version);

describe("database migrations", () => {
	test("numbers migrations from 1 without gaps", () => {
		expect(versions).toEqual(versions.map((_, index) => index + 1));
	});

	test("records every migration once", async () => {
		const database = await createDatabase(":memory:");

		await initializeDatabase(database);
		await initializeDatabase(database);
		expect(await appliedSchemaVersions(database)).toEqual(versions);
		await database.close({ timeout: 0 });
	});

	test("brings a database from every earlier version up to date", async () => {
		for (let reached = 1; reached < MIGRATIONS.length; reached += 1) {
			const database = await createDatabase(":memory:");
			await initializeDatabase(database, MIGRATIONS.slice(0, reached));
			await initializeDatabase(database);
			expect(await appliedSchemaVersions(database)).toEqual(versions);

			const fresh = await createDatabase(":memory:");
			await initializeDatabase(fresh);
			const tables = async (target: typeof database) =>
				(
					await target<Array<{ name: string }>>`
          SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
        `
				).map((row) => row.name);

			expect(await tables(database)).toEqual(await tables(fresh));
			await database.close({ timeout: 0 });
			await fresh.close({ timeout: 0 });
		}
	});

	test("applies later migrations in order", async () => {
		const database = await createDatabase(":memory:");
		const order: number[] = [];
		const step = (version: number) => ({
			version,
			name: `step-${version}`,
			apply: async () => {
				order.push(version);
			},
		});

		await initializeDatabase(database, [step(1), step(3), step(2)]);
		await initializeDatabase(database, [step(1), step(3), step(2)]);
		expect(order).toEqual([1, 2, 3]);
		expect(await appliedSchemaVersions(database)).toEqual([1, 2, 3]);
		await database.close({ timeout: 0 });
	});

	test("rolls back a failed migration and refuses a newer schema", async () => {
		const database = await createDatabase(":memory:");
		const failing = [
			{ version: 1, name: "first", apply: async () => undefined },
			{
				version: 2,
				name: "broken",
				apply: async (target: typeof database) => {
					await target`CREATE TABLE half_done (id INTEGER)`;
					throw new Error("cannot apply");
				},
			},
			{ version: 3, name: "after", apply: async () => undefined },
		];

		await expect(initializeDatabase(database, failing)).rejects.toThrow("cannot apply");
		expect(await appliedSchemaVersions(database)).toEqual([1]);
		expect(await database`SELECT name FROM sqlite_master WHERE name = 'half_done'`).toHaveLength(0);

		await initializeDatabase(database, [...failing.slice(0, 1), { ...failing[2]!, version: 99 }]);
		await expect(initializeDatabase(database)).rejects.toThrow(/newer than this server supports/u);
		await database.close({ timeout: 0 });
	});
});
