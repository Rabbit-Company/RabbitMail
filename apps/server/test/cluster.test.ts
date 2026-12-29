import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { startWitness, type WitnessServer } from "@rabbit-company/cluster/witness-server";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER_DIRECTORY = join(import.meta.dir, "..");

interface ClusterMember {
	id: string;
	kind: string;
	voter: boolean;
	address: string | null;
	connected: boolean;
	leader: boolean;
	behind: number | null;
}

interface ClusterView {
	id: string;
	role: string;
	leaderId: string | null;
	address: string | null;
	members: ClusterMember[];
}

interface ClusterAnswer {
	enabled: boolean;
	locked?: boolean;
	cluster?: ClusterView;
	setup?: { available: boolean; locked: boolean; restarts: boolean; port: number; suggestedAddress: string | null };
}

interface Server {
	name: string;
	folder: string;
	http: number;
	smtp: number;
	cluster: number;
	process: ReturnType<typeof Bun.spawn> | undefined;
	output: string;
}

const servers: Server[] = [];
const folders: string[] = [];
const witnesses: WitnessServer[] = [];

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => resolve(port));
		});
	});
}

async function until<T>(check: () => Promise<T | undefined | false> | T | undefined | false, what: string, timeout = 30_000): Promise<T> {
	const deadline = Date.now() + timeout;

	for (;;) {
		try {
			const result = await check();

			if (result !== undefined && result !== false) {
				return result;
			}
		} catch {}

		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}\n${servers.map((server) => `--- ${server.name}\n${server.output.slice(-1500)}`).join("\n")}`);
		}

		await Bun.sleep(100);
	}
}

async function reserve(name: string): Promise<Server> {
	const folder = await mkdtemp(join(tmpdir(), `rabbitmail-cluster-${name}-`));
	folders.push(folder);
	const server: Server = { name, folder, http: await freePort(), smtp: await freePort(), cluster: await freePort(), process: undefined, output: "" };
	servers.push(server);
	return server;
}

function launch(server: Server, options: { cluster?: boolean | "console"; join?: string; hostname?: string } = {}): void {
	const child = Bun.spawn([process.execPath, options.cluster === "console" ? "src/main.ts" : "src/index.ts"], {
		cwd: SERVER_DIRECTORY,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			...(options.cluster !== false && {
				RABBITMAIL_CLUSTER_NAME: server.name,
				RABBITMAIL_CLUSTER_HOST: "127.0.0.1",
				RABBITMAIL_CLUSTER_PORT: String(server.cluster),
				...(options.join && { RABBITMAIL_CLUSTER_JOIN: options.join }),
			}),
			...(options.cluster !== false &&
				options.cluster !== "console" && {
					RABBITMAIL_CLUSTER: "true",
					RABBITMAIL_CLUSTER_ADDRESS: `127.0.0.1:${server.cluster}`,
				}),
			RABBITMAIL_HOST: "127.0.0.1",
			RABBITMAIL_PORT: String(server.http),
			RABBITMAIL_DATABASE_URL: `sqlite://${join(server.folder, "rabbitmail.db")}`,
			RABBITMAIL_STORAGE_PATH: join(server.folder, "blobs"),
			RABBITMAIL_CREDENTIAL_KEY_PATH: join(server.folder, "credential.key"),
			RABBITMAIL_SMTP_ENABLED: "true",
			RABBITMAIL_SMTP_HOST: "127.0.0.1",
			RABBITMAIL_SMTP_PORT: String(server.smtp),
			RABBITMAIL_SMTP_HOSTNAME: options.hostname ?? "mail.cluster.test",
			RABBITMAIL_BLOCKLIST_CHECKS: "false",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	server.process = child;

	for (const stream of [child.stdout, child.stderr]) {
		void (async () => {
			const decoder = new TextDecoder();

			for await (const chunk of stream as ReadableStream<Uint8Array>) {
				server.output += decoder.decode(chunk, { stream: true });
			}
		})().catch(() => undefined);
	}
}

async function kill(server: Server): Promise<void> {
	const child = server.process;

	if (!child) {
		return;
	}

	server.process = undefined;
	const workers = await readFile(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").catch(() => "");

	for (const worker of workers.split(/\s+/u).filter(Boolean)) {
		try {
			process.kill(Number(worker), "SIGKILL");
		} catch {}
	}

	child.kill("SIGKILL");
	await child.exited;
}

afterEach(async () => {
	await Promise.all(witnesses.splice(0).map((witness) => witness.stop()));
	await Promise.all(servers.splice(0).map((server) => kill(server)));
	await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

class Console {
	cookie = "";
	password = "";

	async request(server: Server, method: string, path: string, body?: unknown): Promise<Response> {
		return await fetch(`http://127.0.0.1:${server.http}${path}`, {
			method,
			headers: {
				Origin: `http://127.0.0.1:${server.http}`,
				...(this.cookie && { Cookie: this.cookie }),
				...(body !== undefined && { "Content-Type": "application/json" }),
			},
			...(body !== undefined && { body: JSON.stringify(body) }),
			signal: AbortSignal.timeout(15_000),
		});
	}

	async signIn(server: Server): Promise<void> {
		const password = await until(() => /^Password: (.+)$/mu.exec(server.output)?.[1], "the first administrator");
		this.password = password;
		const response = await until(async () => {
			const answer = await this.request(server, "POST", "/api/v1/admin/login", { email: "admin@example.com", password });
			return answer.status === 200 ? answer : undefined;
		}, "the administrator to sign in");
		this.cookie = response.headers
			.getSetCookie()
			.map((cookie) => cookie.split(";")[0])
			.join("; ");
	}

	async state(server: Server): Promise<ClusterAnswer | undefined> {
		const response = await this.request(server, "GET", "/api/v1/admin/cluster");
		return response.status === 200 ? ((await response.json()) as ClusterAnswer) : undefined;
	}

	async view(server: Server): Promise<ClusterView | undefined> {
		return (await this.state(server))?.cluster;
	}

	async joinCode(server: Server): Promise<string> {
		const response = await this.request(server, "POST", "/api/v1/admin/cluster/join-codes");
		expect(response.status).toBe(201);
		return ((await response.json()) as { code: string }).code;
	}

	async addDomain(server: Server, name: string): Promise<void> {
		const response = await this.request(server, "POST", "/api/v1/admin/domains", {
			name,
			maxAccounts: 10,
			storageLimitBytes: 1_073_741_824,
			monthlySendLimit: 1000,
		});
		expect(response.status).toBe(201);
	}

	async domains(server: Server): Promise<string[]> {
		const response = await this.request(server, "GET", "/api/v1/admin/domains");
		expect(response.status).toBe(200);
		return ((await response.json()) as { domains: Array<{ name: string }> }).domains.map((domain) => domain.name).sort();
	}
}

function stored(server: Server, table: string, column: string): string[] {
	const database = new Database(join(server.folder, "rabbitmail.db"), { readonly: true });

	try {
		return (database.query(`SELECT ${column} AS value FROM ${table} ORDER BY ${column}`).all() as Array<{ value: string }>).map((row) => row.value);
	} finally {
		database.close();
	}
}

function greeting(port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("No greeting"));
		}, 5000);
		socket.once("data", (chunk: Buffer) => {
			clearTimeout(timer);
			socket.end("QUIT\r\n");
			resolve(chunk.toString());
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

const voters = (view: ClusterView | undefined): number => view?.members.filter((member) => member.voter && member.connected).length ?? 0;

describe("a cluster of RabbitMail servers", () => {
	test("three servers share every change, replace a leader that died and hand the lead over on request", async () => {
		const admin = new Console();
		const a = await reserve("a");
		const b = await reserve("b");
		const c = await reserve("c");
		launch(a);
		await admin.signIn(a);
		expect((await admin.view(a))?.leaderId).toBe("a");

		launch(b, { join: await admin.joinCode(a) });
		await until(async () => (await admin.view(b))?.members.some((member) => member.id === "b" && member.connected), "the second server to join");
		launch(c, { join: await admin.joinCode(b) });
		await until(async () => voters(await admin.view(c)) === 3, "three voting servers");

		await admin.addDomain(c, "through-a-follower.example");
		expect(await admin.domains(b)).toEqual(["through-a-follower.example"]);
		await until(
			() => [a, b, c].every((server) => stored(server, "rabbitmail_domains", "name").includes("through-a-follower.example")),
			"the domain on every server",
		);
		expect(stored(b, "rabbitmail_administrators", "email")).toEqual(["admin@example.com"]);
		expect(await readFile(join(b.folder, "credential.key"))).toEqual(await readFile(join(a.folder, "credential.key")));

		for (const server of [a, b, c]) {
			expect(await greeting(server.smtp)).toStartWith("220 mail.cluster.test");
		}

		const dav = async (server: Server): Promise<unknown[]> => {
			const moved = await fetch(`http://127.0.0.1:${server.http}/caldav`, { redirect: "manual" });
			const found = await fetch(`http://127.0.0.1:${server.http}/caldav/`, { method: "PROPFIND", headers: { Depth: "0" }, body: "<propfind/>" });
			return [moved.status, moved.headers.get("location"), found.status, await found.text()];
		};
		const direct = await dav(a);
		expect(direct[1]).toBe("/caldav/");
		expect(await dav(b)).toEqual(direct);

		await kill(a);
		const afterLoss = await until(async () => {
			const view = await admin.view(b);
			return view && view.leaderId !== "a" && view.leaderId !== null ? view : undefined;
		}, "a new leader");
		expect(["b", "c"]).toContain(afterLoss.leaderId as string);
		expect(await admin.domains(c)).toEqual(["through-a-follower.example"]);
		await admin.addDomain(b, "after-the-loss.example");
		expect(await greeting(b.smtp)).toStartWith("220 ");
		expect(await greeting(c.smtp)).toStartWith("220 ");

		launch(a);
		await until(async () => {
			const view = await admin.view(a);
			return view?.id !== "a" && view?.members.some((member) => member.id === "a" && member.connected && member.behind === 0);
		}, "the old leader to follow");
		await until(() => stored(a, "rabbitmail_domains", "name").includes("after-the-loss.example"), "the old leader to catch up");

		const former = afterLoss.leaderId === "b" ? b : c;
		const handover = await admin.request(former, "POST", "/api/v1/admin/cluster/leader", { id: "a" });
		expect(handover.status).toBe(200);
		await until(async () => (await admin.view(a))?.id === "a", "the first server to lead again");
		await until(async () => (await admin.view(former))?.leaderId === "a", "the former leader to pass requests on");
		expect(former.output).toContain("restarts to follow the new leader");
		expect(await admin.domains(former)).toEqual(["after-the-loss.example", "through-a-follower.example"]);
		expect(await greeting(former.smtp)).toStartWith("220 ");
	}, 180_000);

	test("two servers and a witness replace a leader that died", async () => {
		const admin = new Console();
		const a = await reserve("a");
		const b = await reserve("b");
		const witness = await reserve("w");
		launch(a);
		await admin.signIn(a);
		launch(b, { join: await admin.joinCode(a) });
		await until(async () => (await admin.view(b))?.members.some((member) => member.id === "b" && member.connected), "the second server to join");
		witnesses.push(
			await startWitness({ directory: witness.folder, joinCode: await admin.joinCode(a), port: witness.cluster, hostname: "127.0.0.1", name: witness.name }),
		);
		const view = await until(async () => {
			const current = await admin.view(a);
			return voters(current) === 3 ? current : undefined;
		}, "three voters");
		expect(view.members.find((member) => member.id === "w")?.kind).toBe("witness");
		await admin.addDomain(a, "before-the-loss.example");

		await kill(a);
		await until(async () => (await admin.view(b))?.id === "b", "the second server to lead");
		expect(await admin.domains(b)).toEqual(["before-the-loss.example"]);
		await admin.addDomain(b, "after-the-loss.example");
	}, 120_000);

	test("a server that already holds data becomes the first of a cluster and hands all of it to the next", async () => {
		const admin = new Console();
		const a = await reserve("a");
		const b = await reserve("b");
		launch(a, { cluster: false });
		await admin.signIn(a);
		await admin.addDomain(a, "from-before.example");
		expect(await admin.state(a)).toMatchObject({ enabled: false, setup: { available: true, locked: false, restarts: false } });
		await kill(a);

		launch(a);
		await until(async () => (await admin.view(a))?.leaderId === "a", "the server to lead its own cluster");
		expect(await admin.domains(a)).toEqual(["from-before.example"]);
		launch(b, { join: await admin.joinCode(a) });
		await until(async () => (await admin.view(b))?.members.some((member) => member.id === "b" && member.connected && member.behind === 0), "the copy");
		await until(() => stored(b, "rabbitmail_domains", "name").includes("from-before.example"), "the earlier domain on the new server");
		expect(stored(b, "rabbitmail_administrators", "email")).toEqual(["admin@example.com"]);
		await admin.addDomain(b, "from-after.example");
		await until(() => stored(b, "rabbitmail_domains", "name").length === 2, "the later domain on the new server");

		const second = await reserve("c");
		launch(second, { cluster: false });
		await until(() => second.output.includes("Password: "), "a server with its own data");
		await kill(second);
		launch(second, { join: await admin.joinCode(a) });
		const code = await until(() => second.process?.exitCode ?? undefined, "the refusal");
		expect(code).not.toBe(0);
		expect(second.output).toContain("already holds RabbitMail data");

		await kill(b);
		await kill(a);
		launch(a, { cluster: false });
		await until(() => a.output.includes("left its cluster and runs on its own"), "the server to leave its cluster");
		await until(async () => (await admin.state(a))?.enabled === false, "the server to answer on its own");
		expect(await admin.domains(a)).toEqual(["from-after.example", "from-before.example"]);
		await admin.addDomain(a, "on-its-own.example");
	}, 120_000);

	test("the console turns a cluster on, a new server joins with nothing but a code, and the console turns it off again", async () => {
		const admin = new Console();
		const a = await reserve("a");
		launch(a, { cluster: "console" });
		await admin.signIn(a);
		await admin.addDomain(a, "before-the-cluster.example");
		const off = await admin.state(a);
		expect(off?.enabled).toBe(false);
		expect(off?.setup).toMatchObject({ available: true, locked: false, restarts: true, port: a.cluster });

		const address = `127.0.0.1:${a.cluster}`;
		expect((await admin.request(a, "POST", "/api/v1/admin/cluster/enable", { address, password: "not the password" })).status).toBe(401);
		expect((await admin.request(a, "POST", "/api/v1/admin/cluster/enable", { address: "nowhere", password: admin.password })).status).toBe(400);
		const enabled = await admin.request(a, "POST", "/api/v1/admin/cluster/enable", { address, password: admin.password });
		expect(enabled.status).toBe(202);
		expect(await enabled.json()).toEqual({ restarting: true });
		const first = await until(async () => {
			const view = await admin.view(a);
			return view?.id === "a" ? view : undefined;
		}, "the first server to lead its new cluster");
		expect(first.address).toBe(address);
		expect(await admin.domains(a)).toEqual(["before-the-cluster.example"]);

		const b = await reserve("b");
		const fresh = new Console();
		launch(b, { cluster: "console" });
		await fresh.signIn(b);
		expect((await fresh.request(b, "POST", "/api/v1/admin/cluster/join", { joinCode: "not a code", password: fresh.password })).status).toBe(400);
		const joined = await fresh.request(b, "POST", "/api/v1/admin/cluster/join", { joinCode: await admin.joinCode(a), password: fresh.password });
		expect(joined.status).toBe(202);
		await until(async () => {
			const view = await admin.view(b);
			return view?.id === "a" && view.members.some((member) => member.id === "b" && member.connected && member.behind === 0);
		}, "the second server to follow");
		expect((await admin.view(a))?.members.find((member) => member.id === "b")?.address).toBe(`127.0.0.1:${b.cluster}`);
		await until(() => stored(b, "rabbitmail_domains", "name").includes("before-the-cluster.example"), "the copy on the second server");
		expect(await readFile(join(b.folder, "credential.key"))).toEqual(await readFile(join(a.folder, "credential.key")));

		const c = await reserve("c");
		launch(c, { cluster: "console", join: await admin.joinCode(a) });
		await until(async () => voters(await admin.view(c)) === 3, "three voting servers");
		expect((await admin.view(a))?.members.find((member) => member.id === "c")?.address).toBe(`127.0.0.1:${c.cluster}`);
		await admin.addDomain(c, "in-the-cluster.example");

		const d = await reserve("d");
		launch(d, { cluster: "console", join: await admin.joinCode(a), hostname: "other.cluster.test" });
		await until(() => d.output.includes("Set MAIL_HOSTNAME to mail.cluster.test"), "a server with another hostname to be refused");
		await kill(d);
		expect((await admin.request(a, "DELETE", "/api/v1/admin/cluster/members/d")).status).toBe(200);

		const e = await reserve("e");
		const other = new Console();
		launch(e, { cluster: "console", hostname: "other.cluster.test" });
		await other.signIn(e);
		const mismatch = await other.request(e, "POST", "/api/v1/admin/cluster/join", { joinCode: await admin.joinCode(a), password: other.password });
		expect(mismatch.status).toBe(409);
		expect(((await mismatch.json()) as { error: string }).error).toContain("Set MAIL_HOSTNAME to mail.cluster.test");
		expect((await other.state(e))?.enabled).toBe(false);
		await kill(e);
		expect((await admin.request(a, "DELETE", "/api/v1/admin/cluster/members/e")).status).toBe(200);

		const refused = await admin.request(a, "POST", "/api/v1/admin/cluster/disable", { password: admin.password });
		expect(refused.status).toBe(409);
		await kill(c);
		expect((await admin.request(a, "DELETE", "/api/v1/admin/cluster/members/c")).status).toBe(200);
		await kill(b);
		await until(async () => (await admin.request(a, "DELETE", "/api/v1/admin/cluster/members/b")).status === 200, "the second server to be removed");

		const disabled = await until(async () => {
			const answer = await admin.request(a, "POST", "/api/v1/admin/cluster/disable", { password: admin.password });
			return answer.status === 202 ? answer : undefined;
		}, "the cluster to be turned off");
		expect(await disabled.json()).toEqual({ restarting: true });
		await until(async () => (await admin.state(a))?.enabled === false, "the server to run on its own");
		expect(await admin.domains(a)).toEqual(["before-the-cluster.example", "in-the-cluster.example"]);
		await admin.addDomain(a, "after-the-cluster.example");
		const database = new Database(join(a.folder, "rabbitmail.db"), { readonly: true });
		expect(database.query("SELECT name FROM sqlite_master WHERE name LIKE 'cluster!_%' ESCAPE '!'").all()).toEqual([]);
		database.close();

		const again = await admin.request(a, "POST", "/api/v1/admin/cluster/enable", { address, password: admin.password });
		expect(again.status).toBe(202);
		await until(async () => (await admin.view(a))?.id === "a", "the server to lead a new cluster");
		expect(await admin.domains(a)).toEqual(["after-the-cluster.example", "before-the-cluster.example", "in-the-cluster.example"]);
	}, 240_000);
});
