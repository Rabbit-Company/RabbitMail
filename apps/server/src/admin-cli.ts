import { loadServerConfig } from "./config.ts";
import { createDatabase, initializeDatabase } from "./database/database.ts";
import { AdministratorRepository } from "./database/administrator-repository.ts";

const usage = `Usage: bun src/admin-cli.ts <command>

Commands:
  list            Show the administrator accounts
  reset [email]   Set a new password, turn two-factor sign-in off, remove passkeys and API tokens, and sign out everywhere`;

const [command, email] = Bun.argv.slice(2);
const config = loadServerConfig();
const database = await createDatabase(config.databaseUrl);
await initializeDatabase(database);
const administrators = new AdministratorRepository(database);

try {
	if (command === "list") {
		for (const administrator of await administrators.list()) {
			console.log(administrator.email);
		}
	} else if (command === "reset") {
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
			} else {
				console.log("Administrator reset. Two-factor sign-in is off, passkeys and API tokens are removed and every session has ended.");
				console.log(`Email: ${reset.administrator.email}`);
				console.log(`Password: ${reset.password}`);
			}
		}
	} else {
		console.log(usage);
		process.exitCode = command ? 1 : 0;
	}
} finally {
	await database.close({ timeout: 0 });
}
