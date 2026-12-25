import { createDatabase, initializeDatabase, MIGRATIONS } from "../database/database.ts";

export interface ColumnLayout {
	name: string;
	integer: boolean;
}

export interface TableLayout {
	name: string;
	columns: ColumnLayout[];
	primaryKey: string[];
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/u;
const SKIPPED_TABLES = new Set([
	"rabbitmail_schema_migrations",
	"rabbitmail_sessions",
	"rabbitmail_administrator_sessions",
	"rabbitmail_sign_ins",
	"rabbitmail_sign_in_failures",
	"rabbitmail_shared_activity",
	"rabbitmail_mail_trace",
]);

export function latestSchemaVersion(): number {
	return Math.max(...MIGRATIONS.map((migration) => migration.version));
}

function identifier(value: string): string {
	if (!IDENTIFIER.test(value)) {
		throw new Error(`Unexpected name in the schema: ${value}`);
	}

	return value;
}

function dependencyOrder(tables: Map<string, Set<string>>): string[] {
	const ordered: string[] = [];
	const remaining = new Map([...tables].map(([name, parents]) => [name, new Set([...parents].filter((parent) => parent !== name && tables.has(parent)))]));

	while (remaining.size > 0) {
		const ready = [...remaining].filter(([, parents]) => parents.size === 0).map(([name]) => name);

		if (ready.length === 0) {
			throw new Error(`The tables ${[...remaining.keys()].join(", ")} depend on each other in a cycle`);
		}

		for (const name of ready.sort()) {
			ordered.push(name);
			remaining.delete(name);

			for (const parents of remaining.values()) {
				parents.delete(name);
			}
		}
	}

	return ordered;
}

export async function schemaLayout(version: number): Promise<TableLayout[]> {
	const database = await createDatabase(":memory:");

	try {
		await initializeDatabase(
			database,
			MIGRATIONS.filter((migration) => migration.version <= version),
		);
		const names = await database<{ name: string }[]>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'rabbitmail%' ORDER BY name
    `;
		const dependencies = new Map<string, Set<string>>();
		const layouts = new Map<string, TableLayout>();

		for (const { name } of names) {
			if (SKIPPED_TABLES.has(name)) {
				continue;
			}

			const columns = await database<{ name: string; type: string; pk: number }[]>`
        SELECT name, type, pk FROM pragma_table_info(${name}) ORDER BY cid
      `;
			const parents = await database<{ parent: string }[]>`
        SELECT "table" AS parent FROM pragma_foreign_key_list(${name})
      `;
			const primaryKey = columns
				.filter((column) => column.pk > 0)
				.sort((left, right) => left.pk - right.pk)
				.map((column) => identifier(column.name));

			if (primaryKey.length === 0) {
				throw new Error(`The table ${name} has no primary key`);
			}

			dependencies.set(name, new Set(parents.map((parent) => parent.parent)));
			layouts.set(name, {
				name: identifier(name),
				columns: columns.map((column) => ({ name: identifier(column.name), integer: /INT/iu.test(column.type) })),
				primaryKey,
			});
		}

		return dependencyOrder(dependencies).map((name) => layouts.get(name) as TableLayout);
	} finally {
		await database.close({ timeout: 0 });
	}
}
