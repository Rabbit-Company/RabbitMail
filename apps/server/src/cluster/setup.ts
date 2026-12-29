import { Database } from "bun:sqlite";
import type { SQL } from "bun";
import { resolve4 } from "node:dns/promises";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ClusterError } from "@rabbit-company/cluster";
import { releaseBlobs } from "@rabbit-company/cluster/blobs";
import { loadIdentity, writeRoster } from "@rabbit-company/cluster/files";
import { joinCluster } from "@rabbit-company/cluster/mesh";
import { removeSqliteLog } from "@rabbit-company/cluster/sqlite";
import type { ServerConfig } from "../config.ts";
import { sqliteFilename } from "../database/database.ts";
import { applyShared, clusterNodeId, fetchShared, FORCE_LEADER_FILE } from "./runtime.ts";
import { isClusterAddress, readClusterSettings, writeClusterSettings } from "./settings.ts";

const SUGGESTION_SECONDS = 60;

export interface ClusterSetupState {
	available: boolean;
	reason: string | null;
	locked: boolean;
	port: number;
	suggestedAddress: string | null;
	restarts: boolean;
}

export class ClusterSetupError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export async function leaveCluster(config: ServerConfig): Promise<void> {
	const directory = config.clusterSetup.directory;
	const file = sqliteFilename(config.databaseUrl);
	let left = false;

	if (file && (await Bun.file(file).exists())) {
		const database = new Database(file);

		try {
			left = removeSqliteLog(database);
		} finally {
			database.close();
		}
	}

	if (!left && !(await Bun.file(join(directory, "roster.json")).exists())) {
		return;
	}

	if (config.storage.driver === "filesystem") {
		await releaseBlobs(config.storage.path);
	}

	for (const name of ["roster.json", FORCE_LEADER_FILE, "entry.sock", "door.sock"]) {
		await rm(join(directory, name), { force: true });
	}

	if (readClusterSettings(directory)?.enabled) {
		writeClusterSettings(directory, { enabled: false });
	}

	console.log("RabbitMail left its cluster and runs on its own");
}

export class ClusterSetup {
	readonly #config: ServerConfig;
	readonly #database: SQL;
	readonly #restart: ((reason: string) => void) | undefined;
	#suggested: { address: string | null; at: number } | undefined;
	#busy = false;

	constructor(config: ServerConfig, database: SQL, restart: ((reason: string) => void) | undefined) {
		this.#config = config;
		this.#database = database;
		this.#restart = restart;
	}

	async state(): Promise<ClusterSetupState> {
		const sqlite = sqliteFilename(this.#config.databaseUrl) !== undefined;
		return {
			available: sqlite,
			reason: sqlite ? null : "A cluster needs the SQLite database that RabbitMail uses by default, because every server keeps its own copy of the data.",
			locked: this.#config.clusterSetup.locked,
			port: this.#config.clusterSetup.port,
			suggestedAddress: await this.#suggestion(),
			restarts: this.#restart !== undefined,
		};
	}

	async turnOn(address: string): Promise<boolean> {
		this.#require();

		if (!isClusterAddress(address)) {
			throw new ClusterSetupError(400, "The address must be a host and a port, such as 203.0.113.10:8026");
		}

		writeClusterSettings(this.#config.clusterSetup.directory, { enabled: true, address });
		this.#restart?.("to turn the cluster on");
		return this.#restart !== undefined;
	}

	async join(code: string, address: string | undefined): Promise<boolean> {
		this.#require();

		if (address !== undefined && !isClusterAddress(address)) {
			throw new ClusterSetupError(400, "The address must be a host and a port, such as 203.0.113.10:8026");
		}

		if (this.#busy) {
			throw new ClusterSetupError(409, "This server is already joining a cluster");
		}

		this.#busy = true;

		try {
			await this.#requireEmpty();
			const settings = this.#config.clusterSetup;
			const id = await clusterNodeId(settings);
			const identity = await loadIdentity(join(settings.directory, "identity.json"), id);
			const roster = await joinCluster({ code, id, identity, ...(address ? { address } : { port: settings.port }), timeout: 20_000 });
			const own = address ?? roster.members.find((member) => member.id === id)?.address;
			const shared = await fetchShared(id, identity, roster, 20_000);

			try {
				applyShared({ ...this.#config }, shared);
			} catch (error) {
				throw new ClusterSetupError(409, `${error instanceof Error ? error.message : String(error)}, then join with a new code`);
			}

			await writeRoster(join(settings.directory, "roster.json"), roster);
			writeClusterSettings(settings.directory, { enabled: true, ...(own && { address: own }), reset: true, joining: true });
		} catch (error) {
			if (!(error instanceof ClusterError)) {
				throw error;
			}

			if (error.code === "invalid") {
				throw new ClusterSetupError(400, "This is not a join code");
			}

			if (error.code === "refused") {
				throw new ClusterSetupError(409, "The join code is wrong, was used by another server or is older than one hour. Create a new one");
			}

			throw new ClusterSetupError(
				502,
				`The server that made the code did not answer. Check that port ${this.#config.clusterSetup.port} is open between the servers and that the code is from the leading server`,
			);
		} finally {
			this.#busy = false;
		}

		this.#restart?.("to join the cluster");
		return this.#restart !== undefined;
	}

	#require(): void {
		if (this.#config.clusterSetup.locked) {
			throw new ClusterSetupError(409, "RABBITMAIL_CLUSTER is set to false on this server, so the cluster is turned on there as well");
		}

		if (sqliteFilename(this.#config.databaseUrl) === undefined) {
			throw new ClusterSetupError(409, "A cluster needs the SQLite database that RabbitMail uses by default");
		}
	}

	async #requireEmpty(): Promise<void> {
		const refusal = "This server already holds domains or mail. Only a new, empty server can join a cluster, because it receives a copy of everything";
		const [domains] = await this.#database<Array<{ total: number }>>`SELECT COUNT(*) AS total FROM rabbitmail_domains`;
		const [accounts] = await this.#database<Array<{ total: number }>>`SELECT COUNT(*) AS total FROM rabbitmail_accounts`;

		if (Number(domains?.total ?? 0) > 0 || Number(accounts?.total ?? 0) > 0) {
			throw new ClusterSetupError(409, refusal);
		}

		if (this.#config.storage.driver === "filesystem") {
			const stored = await readdir(this.#config.storage.path).catch(() => []);

			if (stored.some((name) => name !== "lost+found")) {
				throw new ClusterSetupError(409, refusal);
			}
		}
	}

	async #suggestion(): Promise<string | null> {
		const port = this.#config.clusterSetup.port;

		if (this.#config.clusterSetup.address) {
			return this.#config.clusterSetup.address;
		}

		if (this.#config.mailPublicIpv4) {
			return `${this.#config.mailPublicIpv4}:${port}`;
		}

		if (this.#suggested && Date.now() - this.#suggested.at < SUGGESTION_SECONDS * 1000) {
			return this.#suggested.address;
		}

		let address: string | null = null;

		if (this.#config.smtpHostname !== "localhost") {
			const found = await Promise.race([resolve4(this.#config.smtpHostname).catch(() => []), Bun.sleep(2000).then(() => [] as string[])]);
			address = found.length === 1 ? `${found[0]}:${port}` : null;
		}

		this.#suggested = { address, at: Date.now() };
		return address;
	}
}
