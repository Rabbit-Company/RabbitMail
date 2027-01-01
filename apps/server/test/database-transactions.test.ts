import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../src/database/database.ts";

let folder: string | undefined;

afterEach(() => {
	if (folder) rmSync(folder, { recursive: true, force: true });
	folder = undefined;
});

describe("database transactions", () => {
	test("hold the write lock from the start, so a second connection cannot slip in between a read and a write", async () => {
		folder = mkdtempSync(join(tmpdir(), "rabbitmail-transactions-"));
		const file = join(folder, "rabbitmail.db");
		const database = await createDatabase(`sqlite://${file}`);
		await database.unsafe("CREATE TABLE counters (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)");
		await database.unsafe("INSERT INTO counters (id, value) VALUES (1, 0)");
		const other = new Database(file);
		other.exec("PRAGMA busy_timeout = 0");
		let refused = "";

		await database.begin(async (transaction) => {
			const [row] = (await transaction`SELECT value FROM counters WHERE id = ${1}`) as Array<{ value: number }>;

			try {
				other.exec("UPDATE counters SET value = 100 WHERE id = 1");
			} catch (error) {
				refused = error instanceof Error ? error.message : String(error);
			}

			await transaction`UPDATE counters SET value = ${(row?.value ?? 0) + 1} WHERE id = ${1}`;
		});

		expect(refused).toContain("locked");
		expect(other.query("SELECT value FROM counters WHERE id = 1").get()).toEqual({ value: 1 });
		other.close();
		await database.close({ timeout: 0 });
	});
});
