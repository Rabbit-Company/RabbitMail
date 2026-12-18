import type { VaultObjectDescriptor } from "@rabbitmail/protocol";
import type { SQL } from "bun";
import { BlobNotFoundError, type BlobStore } from "@rabbitmail/storage";
import { appliedSchemaVersions, initializeDatabase, MIGRATIONS } from "../database/database.ts";
import { vaultObjectBlobKey } from "../services/encrypted-message-store.ts";
import { outboundBlobKey } from "../services/outbound-mail.ts";
import { scheduledBlobKey } from "../services/scheduled-mail.ts";
import { BackupFormatError, BackupWriter, readBackup, RecordType, type BackupRecord, type ByteSink, type KdfParameters } from "./backup-file.ts";
import { latestSchemaVersion, schemaLayout, type TableLayout } from "./schema-layout.ts";

const PAGE_ROWS = 1000;
const INSERT_ROWS = 200;
const BLOB_CONCURRENCY = 8;
const BLOB_PREFIXES = ["vault/", "outbound/", "scheduled/"];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Value = string | number | null;
type Row = Record<string, unknown>;

interface Manifest {
	format: 1;
	createdAt: string;
	schemaVersion: number;
	tables: string[];
}

export interface BackupSummary {
	createdAt: string;
	schemaVersion: number;
	tables: Record<string, number>;
	blobs: number;
	missingBlobs: number;
}

export interface BackupSource {
	database: SQL;
	blobs: BlobStore;
	credentialKey: Uint8Array;
}

export interface RestoreTarget {
	database: SQL;
	blobs: BlobStore;
	acceptCredentialKey(key: Uint8Array): Promise<void>;
}

export class RestoreRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RestoreRefusedError";
	}
}

function adapter(database: SQL): string {
	return String((database.options as { adapter?: string }).adapter ?? "sqlite");
}

function placeholders(database: SQL, count: number): string {
	return adapter(database) === "postgres"
		? Array.from({ length: count }, (_, index) => `$${index + 1}`).join(", ")
		: Array.from({ length: count }, () => "?").join(", ");
}

function exportValue(value: unknown, integer: boolean): Value {
	if (value === null || value === undefined) {
		return null;
	}

	if (integer) {
		const number = typeof value === "number" ? value : Number(value);
		return Number.isSafeInteger(number) ? number : String(value);
	}

	if (typeof value === "string" || typeof value === "number") {
		return value;
	}

	if (value instanceof Date) {
		return value.toISOString();
	}

	throw new Error(`Unexpected ${typeof value} value in the database`);
}

function importValue(value: Value, integer: boolean): string | number | bigint | null {
	if (value === null || !integer || typeof value === "number") {
		return value;
	}

	if (!/^-?\d+$/u.test(value)) {
		throw new BackupFormatError("The backup holds a damaged number");
	}

	const number = Number(value);
	return Number.isSafeInteger(number) ? number : BigInt(value);
}

function json(value: unknown): Uint8Array {
	return encoder.encode(JSON.stringify(value));
}

function parse<T>(record: BackupRecord): T {
	try {
		return JSON.parse(decoder.decode(record.data)) as T;
	} catch {
		throw new BackupFormatError("The backup is damaged");
	}
}

async function currentSchemaVersion(database: SQL): Promise<number> {
	return Math.max(0, ...(await appliedSchemaVersions(database)));
}

async function blobKeysOf(table: string, rows: Row[]): Promise<string[]> {
	if (table === "rabbitmail_vault_objects") {
		return Promise.all(
			rows.map((row) =>
				vaultObjectBlobKey(String(row.owner_id), {
					accountId: String(row.mail_account_id),
					purpose: String(row.purpose) as VaultObjectDescriptor["purpose"],
					objectId: String(row.object_id),
				}),
			),
		);
	}

	if (table === "rabbitmail_outbound_messages") {
		return rows.map((row) => outboundBlobKey(String(row.id)));
	}

	if (table === "rabbitmail_scheduled_messages") {
		return rows.map((row) => scheduledBlobKey(String(row.id)));
	}

	return [];
}

async function copyBlobs(keys: string[], blobs: BlobStore, writer: BackupWriter, summary: BackupSummary): Promise<void> {
	for (let start = 0; start < keys.length; start += BLOB_CONCURRENCY) {
		const batch = keys.slice(start, start + BLOB_CONCURRENCY);
		const contents = await Promise.all(
			batch.map((key) => blobs.get(key).catch((error: unknown) => (error instanceof BlobNotFoundError ? null : Promise.reject(error)))),
		);

		for (const [index, data] of contents.entries()) {
			if (data) {
				await writer.record(RecordType.Blob, batch[index] as string, data);
				summary.blobs += 1;
			} else {
				summary.missingBlobs += 1;
			}
		}
	}
}

async function copyTable(transaction: SQL, table: TableLayout, blobs: BlobStore, writer: BackupWriter, summary: BackupSummary): Promise<void> {
	const columns = table.columns.map((column) => column.name);
	const order = table.primaryKey.join(", ");
	const select = `SELECT ${columns.join(", ")} FROM ${table.name}`;
	const after = `WHERE (${order}) > (${placeholders(transaction, table.primaryKey.length)})`;
	let last: unknown[] | null = null;
	summary.tables[table.name] = 0;

	for (;;) {
		const rows: Row[] = await transaction.unsafe(`${select} ${last ? after : ""} ORDER BY ${order} LIMIT ${PAGE_ROWS}`, last ?? []);

		if (rows.length === 0) {
			return;
		}

		await writer.record(
			RecordType.Rows,
			table.name,
			json({ columns, rows: rows.map((row) => table.columns.map((column) => exportValue(row[column.name], column.integer))) }),
		);
		summary.tables[table.name] = (summary.tables[table.name] ?? 0) + rows.length;
		await copyBlobs(await blobKeysOf(table.name, rows), blobs, writer, summary);
		const final = rows[rows.length - 1] as Row;
		last = table.primaryKey.map((column) => final[column]);

		if (rows.length < PAGE_ROWS) {
			return;
		}
	}
}

export async function createBackup(source: BackupSource, sink: ByteSink, passphrase: string, kdf?: KdfParameters): Promise<BackupSummary> {
	const schemaVersion = await currentSchemaVersion(source.database);

	if (schemaVersion > latestSchemaVersion()) {
		throw new Error(`The database schema version ${schemaVersion} is newer than this RabbitMail supports`);
	}

	const layout = await schemaLayout(schemaVersion);
	const summary: BackupSummary = { createdAt: new Date().toISOString(), schemaVersion, tables: {}, blobs: 0, missingBlobs: 0 };
	const writer = await BackupWriter.open(sink, passphrase, kdf);
	const manifest: Manifest = { format: 1, createdAt: summary.createdAt, schemaVersion, tables: layout.map((table) => table.name) };
	await writer.record(RecordType.Manifest, "manifest", json(manifest));
	await writer.record(RecordType.CredentialKey, "credential-key", source.credentialKey);

	await source.database.begin(async (transaction) => {
		if (adapter(source.database) === "postgres") {
			await transaction.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
		}

		for (const table of layout) {
			await copyTable(transaction, table, source.blobs, writer, summary);
		}
	});

	await writer.record(RecordType.End, "summary", json(summary));
	await writer.finish();
	return summary;
}

async function readManifest(records: AsyncIterator<BackupRecord>): Promise<Manifest> {
	const first = await records.next();

	if (first.done || first.value.type !== RecordType.Manifest) {
		throw new BackupFormatError("The backup is damaged");
	}

	const manifest = parse<Manifest>(first.value);

	if (manifest.format !== 1 || !Number.isSafeInteger(manifest.schemaVersion) || manifest.schemaVersion < 1 || !Array.isArray(manifest.tables)) {
		throw new BackupFormatError("The backup is damaged");
	}

	if (manifest.schemaVersion > latestSchemaVersion()) {
		throw new RestoreRefusedError("This backup was made by a newer RabbitMail. Update RabbitMail first");
	}

	return manifest;
}

interface RecordHandlers {
	credentialKey(key: Uint8Array): Promise<void>;
	rows(table: TableLayout, rows: Row[]): Promise<void>;
	blob(key: string, data: Uint8Array): Promise<void>;
}

async function consume(records: AsyncIterator<BackupRecord>, layout: TableLayout[], handlers: RecordHandlers): Promise<BackupSummary> {
	const tables = new Map(layout.map((table) => [table.name, table]));
	const counted: BackupSummary = { createdAt: "", schemaVersion: 0, tables: {}, blobs: 0, missingBlobs: 0 };
	let keySeen = false;
	let tableIndex = 0;

	for (;;) {
		const next = await records.next();

		if (next.done) {
			throw new BackupFormatError("The backup is incomplete");
		}

		const record = next.value;

		if (record.type === RecordType.CredentialKey) {
			if (keySeen || record.data.length !== 32) {
				throw new BackupFormatError("The backup is damaged");
			}

			keySeen = true;
			await handlers.credentialKey(record.data);
		} else if (record.type === RecordType.Rows) {
			const table = tables.get(record.name);
			const index = layout.findIndex((candidate) => candidate.name === record.name);
			const content = parse<{ columns: string[]; rows: Value[][] }>(record);
			const columns = table?.columns ?? [];

			if (!table || index < tableIndex || !Array.isArray(content.rows) || content.columns.join(",") !== columns.map((column) => column.name).join(",")) {
				throw new BackupFormatError("The backup does not match its database layout");
			}

			tableIndex = index;
			const rows = content.rows.map((values) => {
				if (!Array.isArray(values) || values.length !== columns.length) {
					throw new BackupFormatError("The backup is damaged");
				}

				return Object.fromEntries(columns.map((column, position) => [column.name, importValue(values[position] ?? null, column.integer)]));
			});
			await handlers.rows(table, rows);
			counted.tables[table.name] = (counted.tables[table.name] ?? 0) + rows.length;
		} else if (record.type === RecordType.Blob) {
			if (!BLOB_PREFIXES.some((prefix) => record.name.startsWith(prefix))) {
				throw new BackupFormatError("The backup holds a file outside the mail storage");
			}

			await handlers.blob(record.name, record.data);
			counted.blobs += 1;
		} else if (record.type === RecordType.End) {
			const expected = parse<BackupSummary>(record);

			if (!keySeen || (await records.next()).done !== true) {
				throw new BackupFormatError("The backup is damaged");
			}

			for (const table of layout) {
				if ((expected.tables[table.name] ?? 0) !== (counted.tables[table.name] ?? 0)) {
					throw new BackupFormatError(`The backup is missing rows of ${table.name}`);
				}
			}

			if (expected.blobs !== counted.blobs) {
				throw new BackupFormatError("The backup is missing stored mail");
			}

			return { ...expected, tables: counted.tables };
		} else {
			throw new BackupFormatError("The backup is damaged");
		}
	}
}

export async function verifyBackup(source: AsyncIterable<Uint8Array>, passphrase: string): Promise<BackupSummary> {
	const records = readBackup(source, passphrase);
	const manifest = await readManifest(records);
	const layout = await schemaLayout(manifest.schemaVersion);
	return consume(records, layout, {
		credentialKey: async () => undefined,
		rows: async () => undefined,
		blob: async () => undefined,
	});
}

async function ensureEmpty(database: SQL, layout: TableLayout[]): Promise<void> {
	for (const table of layout) {
		const rows: unknown[] = await database.unsafe(`SELECT 1 AS present FROM ${table.name} LIMIT 1`);

		if (rows.length > 0) {
			throw new RestoreRefusedError(
				`The database already holds data, for example in ${table.name}. Restore into a new empty database, or remove the old one first while the server is stopped`,
			);
		}
	}
}

export async function restoreBackup(target: RestoreTarget, source: AsyncIterable<Uint8Array>, passphrase: string): Promise<BackupSummary> {
	const records = readBackup(source, passphrase);
	const manifest = await readManifest(records);
	const existing = Math.max(0, ...(await appliedSchemaVersions(target.database).catch(() => [] as number[])));

	if (existing > 0) {
		await ensureEmpty(target.database, await schemaLayout(existing));
	}

	if (existing > manifest.schemaVersion) {
		throw new RestoreRefusedError("The database was set up by a newer RabbitMail than the backup. Restore into a new empty database");
	}

	await initializeDatabase(
		target.database,
		MIGRATIONS.filter((migration) => migration.version <= manifest.schemaVersion),
	);
	const layout = await schemaLayout(manifest.schemaVersion);

	const summary = await target.database.begin((transaction) =>
		consume(records, layout, {
			credentialKey: (key) => target.acceptCredentialKey(key),
			rows: async (table, rows) => {
				const columns = table.columns.map((column) => column.name);

				for (let start = 0; start < rows.length; start += INSERT_ROWS) {
					await transaction`INSERT INTO ${transaction(table.name)} ${transaction(rows.slice(start, start + INSERT_ROWS), ...columns)}`;
				}
			},
			blob: (key, data) => target.blobs.put(key, data),
		}),
	);

	await initializeDatabase(target.database);
	return summary;
}
