import type { SQL } from "bun";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FORCE_LEADER_FILE } from "./cluster/runtime.ts";
import { loadServerConfig } from "./config.ts";
import { createDatabase, initializeDatabase } from "./database/database.ts";
import { AdministratorRepository } from "./database/administrator-repository.ts";

const usage = `Usage: bun src/admin-cli.ts <command>

Commands:
  list            Show the administrator accounts
  reset [email]   Set a new password, turn two-factor sign-in off, remove passkeys and API tokens, and sign out everywhere
  force-leader    Make this server lead its cluster without asking the others. Only for when most servers are lost for good`;

const [command, email] = Bun.argv.slice(2);
const config = loadServerConfig();

async function recorded(database: SQL): Promise<boolean> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const rows = (await database`SELECT COUNT(*) AS pending FROM cluster_pending`.catch(() => [{ pending: 0 }])) as Array<{ pending: number }>;
		if (Number(rows[0]?.pending ?? 0) === 0) return true;
		await Bun.sleep(100);
	}
	return false;
}

async function forceLeader(): Promise<void> {
	if (!config.cluster) {
		console.error("This server is not part of a cluster");
		process.exitCode = 1;
		return;
	}

	const path = join(config.cluster.directory, FORCE_LEADER_FILE);
	await mkdir(config.cluster.directory, { recursive: true, mode: 0o700 });
	await writeFile(path, "", { mode: 0o600 });

	for (let attempt = 0; attempt < 100; attempt += 1) {
		await Bun.sleep(100);
		if (!(await Bun.file(path).exists())) {
			console.log("This server leads the cluster now. Servers that come back later follow it and drop what only they had.");
			return;
		}
	}

	console.log("The request is saved. This server takes the lead as soon as it runs.");
}

if (command === "force-leader") {
	await forceLeader();
} else if (command === "list" || command === "reset") {
	const database = await createDatabase(config.databaseUrl);

	try {
		if (!config.cluster) {
			await initializeDatabase(database);
		}

		const administrators = new AdministratorRepository(database);

		if (command === "list") {
			for (const administrator of await administrators.list()) {
				console.log(administrator.email);
			}
		} else {
			const all = await administrators.list();
			const target = email ?? (all.length === 1 ? all[0]?.email : undefined);

			if (!target) {
				console.error("Name the administrator to reset, for example: reset admin@example.com");
				process.exitCode = 1;
			} else {
				const reset = await administrators.resetPassword(target);

				if (!reset) {
					console.error(`No administrator uses ${target}`);
					process.exitCode = 1;
				} else if (config.cluster && !(await recorded(database))) {
					console.error("The cluster did not take the change. Run this on the leading server while it runs.");
					process.exitCode = 1;
				} else {
					console.log("Administrator reset. Two-factor sign-in is off, passkeys and API tokens are removed and every session has ended.");
					console.log(`Email: ${reset.administrator.email}`);
					console.log(`Password: ${reset.password}`);
				}
			}
		}
	} catch (error) {
		if (config.cluster && error instanceof Error && error.message.includes("does not lead")) {
			console.error("This server follows another one. Run this on the leading server.");
			process.exitCode = 1;
		} else {
			throw error;
		}
	} finally {
		await database.close({ timeout: 0 });
	}
} else {
	console.log(usage);
	process.exitCode = command ? 1 : 0;
}
