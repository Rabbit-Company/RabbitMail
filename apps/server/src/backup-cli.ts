import { open, rename, rm } from "node:fs/promises";
import { decodeKey, writeCredentialKey } from "./auth/credential-cipher.ts";
import { MIN_PASSPHRASE_LENGTH, type ByteSink } from "./backup/backup-file.ts";
import { createBackup, restoreBackup, RestoreRefusedError, verifyBackup, type BackupSummary } from "./backup/backup.ts";
import { loadServerConfig } from "./config.ts";
import { createDatabase } from "./database/database.ts";
import { createBlobStore } from "./storage/create-store.ts";

const usage = `Usage: bun src/backup-cli.ts <command> <file>

Commands:
  create <file>   Write an encrypted backup of the database, the stored mail and the credential key
  verify <file>   Decrypt and check every part of a backup without changing anything
  restore <file>  Restore a backup into an empty database while the server is stopped

Use - as the file to write to standard output or read from standard input.
The passphrase comes from RABBITMAIL_BACKUP_PASSPHRASE, from the file named in
RABBITMAIL_BACKUP_PASSPHRASE_FILE, or is asked for when neither is set.`;

function log(message: string): void {
	process.stderr.write(`${message}\n`);
}

async function askHidden(question: string): Promise<string> {
	const input = process.stdin;

	if (!input.isTTY) {
		throw new Error("Set RABBITMAIL_BACKUP_PASSPHRASE or RABBITMAIL_BACKUP_PASSPHRASE_FILE when no terminal is attached");
	}

	process.stderr.write(question);
	input.setRawMode(true);
	input.resume();

	return new Promise((resolve, reject) => {
		let value: string[] = [];
		const finish = (error: Error | null) => {
			input.off("data", onData);
			input.setRawMode(false);
			input.pause();
			process.stderr.write("\n");

			if (error) {
				reject(error);
			} else {
				resolve(value.join(""));
			}
		};
		const onData = (chunk: Buffer) => {
			for (const character of chunk.toString("utf8")) {
				if (character === "\r" || character === "\n") {
					finish(null);
					return;
				}

				if (character === "\u0003" || character === "\u0004") {
					finish(new Error("Cancelled"));
					return;
				}

				if (character === "\u007f" || character === "\b") {
					value = value.slice(0, -1);
				} else if (character >= " ") {
					value.push(character);
				}
			}
		};
		input.on("data", onData);
	});
}

async function passphrase(confirm: boolean, stdinBusy: boolean): Promise<string> {
	const fromEnvironment = process.env.RABBITMAIL_BACKUP_PASSPHRASE;
	const file = process.env.RABBITMAIL_BACKUP_PASSPHRASE_FILE;
	let value: string;

	if (fromEnvironment) {
		value = fromEnvironment;
	} else if (file) {
		value = (await Bun.file(file).text()).replace(/\r?\n$/u, "");
	} else if (stdinBusy) {
		throw new Error("Set RABBITMAIL_BACKUP_PASSPHRASE or RABBITMAIL_BACKUP_PASSPHRASE_FILE when the backup comes from standard input");
	} else {
		value = await askHidden("Backup passphrase: ");

		if (confirm && (await askHidden("Repeat the passphrase: ")) !== value) {
			throw new Error("The passphrases do not match");
		}
	}

	if (confirm && [...value].length < MIN_PASSPHRASE_LENGTH) {
		throw new Error(`The passphrase must have at least ${MIN_PASSPHRASE_LENGTH} characters`);
	}

	return value;
}

function describe(summary: BackupSummary): string {
	const rows = Object.values(summary.tables).reduce((total, count) => total + count, 0);
	const accounts = summary.tables.rabbitmail_accounts ?? 0;
	return `${accounts} accounts, ${rows} database rows and ${summary.blobs} stored messages from schema version ${summary.schemaVersion}, made ${summary.createdAt}`;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

async function existingCredentialKey(configured: string | undefined, path: string): Promise<Uint8Array> {
	if (configured) {
		return decodeKey(configured);
	}

	const file = Bun.file(path);

	if (!(await file.exists())) {
		throw new Error(`No credential key at ${path}. Run the backup with the same settings as the server`);
	}

	return decodeKey((await file.text()).trim());
}

async function create(path: string): Promise<void> {
	const config = loadServerConfig();
	const credentialKey = await existingCredentialKey(config.credentialKey, config.credentialKeyPath);
	const secret = await passphrase(true, false);
	const database = await createDatabase(config.databaseUrl);
	const temporary = `${path}.${crypto.randomUUID()}.partial`;
	const handle = path === "-" ? null : await open(temporary, "wx", 0o600);
	const stdout = handle ? null : Bun.stdout.writer();
	const sink: ByteSink = {
		write: async (bytes) => {
			if (handle) {
				await handle.write(bytes);
			} else if (stdout) {
				stdout.write(bytes);
				await stdout.flush();
			}
		},
	};

	try {
		const summary = await createBackup({ database, blobs: createBlobStore(config.storage), credentialKey }, sink, secret);

		if (handle) {
			await handle.sync();
			await handle.close();
			await rename(temporary, path);
		} else {
			await stdout?.end();
		}

		log(`Backup written: ${describe(summary)}`);

		if (summary.missingBlobs > 0) {
			log(`${summary.missingBlobs} messages were deleted while the backup ran and are not in it`);
		}
	} catch (error) {
		if (handle) {
			await handle.close().catch(() => undefined);
			await rm(temporary, { force: true });
		}

		throw error;
	} finally {
		await database.close({ timeout: 0 });
	}
}

async function* source(path: string): AsyncIterable<Uint8Array> {
	const reader = (path === "-" ? Bun.stdin.stream() : Bun.file(path).stream()).getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			yield value;
		}
	} finally {
		reader.releaseLock();
	}
}

async function verify(path: string): Promise<void> {
	if (path !== "-" && !(await Bun.file(path).exists())) {
		throw new Error(`No file at ${path}`);
	}

	const summary = await verifyBackup(source(path), await passphrase(false, path === "-"));
	log(`The backup is complete and intact: ${describe(summary)}`);
}

async function restore(path: string): Promise<void> {
	if (path !== "-" && !(await Bun.file(path).exists())) {
		throw new Error(`No file at ${path}`);
	}

	const config = loadServerConfig();
	const secret = await passphrase(false, path === "-");
	const database = await createDatabase(config.databaseUrl);

	try {
		const summary = await restoreBackup(
			{
				database,
				blobs: createBlobStore(config.storage),
				acceptCredentialKey: async (key) => {
					if (config.credentialKey) {
						if (!equalBytes(decodeKey(config.credentialKey), key)) {
							throw new RestoreRefusedError(
								"RABBITMAIL_CREDENTIAL_KEY is not the key from the backup. Unset it so the key is written to the key file, or set it to the old key",
							);
						}

						return;
					}

					const file = Bun.file(config.credentialKeyPath);

					if (await file.exists()) {
						if (!equalBytes(decodeKey((await file.text()).trim()), key)) {
							throw new RestoreRefusedError(`${config.credentialKeyPath} holds a different key. Move it away first`);
						}

						return;
					}

					await writeCredentialKey(config.credentialKeyPath, key);
				},
			},
			source(path),
			secret,
		);
		log(`Restored ${describe(summary)}`);
		log("Every session was left out of the backup, so everyone signs in again.");
	} finally {
		await database.close({ timeout: 0 });
	}
}

const [command, path] = Bun.argv.slice(2);
const commands: Record<string, (path: string) => Promise<void>> = { create, verify, restore };
const run = command ? commands[command] : undefined;

if (!run || !path) {
	console.log(usage);
	process.exitCode = command ? 1 : 0;
} else {
	try {
		await run(path);
	} catch (error) {
		log(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
