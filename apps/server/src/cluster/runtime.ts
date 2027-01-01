import { Database } from "bun:sqlite";
import type { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, isIPv6, type Server as NetServer, type Socket } from "node:net";
import { join } from "node:path";
import { ClusterError, ClusterNode, type MemberKind } from "@rabbit-company/cluster";
import { ClusterBlobs } from "@rabbit-company/cluster/blobs";
import { loadIdentity, readRoster, writeRoster } from "@rabbit-company/cluster/files";
import { Mesh, joinCluster, type Identity, type Roster } from "@rabbit-company/cluster/mesh";
import { SqliteLogStore } from "@rabbit-company/cluster/sqlite";
import { addressMatcher } from "@rabbitmail/smtp";
import type { BlobStore } from "@rabbitmail/storage";
import { Web } from "@rabbit-company/web";
import { getClientIp } from "@rabbit-company/web-middleware/ip-extract";
import { loadOrCreateCredentialKey, writeCredentialKey } from "../auth/credential-cipher.ts";
import { SecretCipher } from "../auth/secret-cipher.ts";
import { filesystemStoragePath, type ClusterSettings, type ServerConfig } from "../config.ts";
import { CertificateRepository } from "../database/certificate-repository.ts";
import { createDatabase, initializeDatabase, sqliteFilename } from "../database/database.ts";
import { isStream } from "../routes/streams.ts";
import { clientAddress } from "../services/client-address.ts";
import { WebListener } from "../services/web-listener.ts";
import { ClusterBlobStore } from "./blob-store.ts";
import { readSharedSettings, sharedSettings, writeClusterSettings, writeSharedSettings, type SharedSettings, type SharedStorage } from "./settings.ts";
import { RESTART_EXIT_CODE } from "./supervisor.ts";
import { connectTarget, MeshTunnel, type TunnelTarget } from "./tunnel.ts";

export const FORCE_LEADER_FILE = "force-leader";
export const CLIENT_HEADER = "x-rabbitmail-cluster-client";
const KEY_REQUEST = "rabbitmail:cluster.key";
const INFO_REQUEST = "rabbitmail:cluster.info";
const SHARED_REQUEST = "rabbitmail:cluster.shared";
const LEADER_WAIT_MS = 10_000;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface ClusterApplication {
	fetch(request: Request, server: unknown): Response | Promise<Response>;
	services: Record<string, number>;
}

export interface ClusterMemberView {
	id: string;
	kind: MemberKind;
	voter: boolean;
	address: string | null;
	self: boolean;
	leader: boolean;
	connected: boolean;
	roundTripMs: number | null;
	behind: number | null;
	lastSeenMs: number | null;
	clockOffsetMs: number | null;
	version: string | null;
}

export interface ClusterView {
	id: string;
	role: string;
	leaderId: string | null;
	term: number;
	degraded: boolean;
	address: string | null;
	port: number;
	lastIndex: number;
	commitIndex: number;
	files: { adopted: boolean; queued: number; sweeping: boolean } | null;
	members: ClusterMemberView[];
}

interface LocalService {
	target: TunnelTarget;
	proxied: boolean;
}

function sleep(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function plainAddress(address: string | undefined): string {
	if (!address) return "unknown";
	return address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : address;
}

function proxyPreface(address: string, port: number): Uint8Array {
	if (address === "unknown") return encoder.encode("PROXY UNKNOWN\r\n");
	return encoder.encode(isIPv6(address) ? `PROXY TCP6 ${address} ::1 1 ${port}\r\n` : `PROXY TCP4 ${address} 127.0.0.1 1 ${port}\r\n`);
}

function unavailable(message: string): Response {
	return Response.json({ error: message }, { status: 503, headers: { "retry-after": "1" } });
}

async function nodeId(settings: ClusterSettings): Promise<string> {
	const path = join(settings.directory, "node.json");
	try {
		const saved = JSON.parse(await readFile(path, "utf8")) as { id?: unknown };
		if (typeof saved.id === "string" && saved.id) {
			if (settings.name && settings.name !== saved.id) {
				console.warn(`RabbitMail keeps the cluster name ${saved.id}. RABBITMAIL_CLUSTER_NAME cannot rename a server that already joined`);
			}
			return saved.id;
		}
	} catch {}
	const id = settings.name ?? `node-${randomBytes(4).toString("hex")}`;
	await writeFile(path, JSON.stringify({ id }), { mode: 0o600 });
	return id;
}

function isServer(node: ClusterNode, id: string): boolean {
	return node.status().config.members.some((member) => member.id === id && member.kind === "node");
}

async function requireEmpty(config: ServerConfig): Promise<void> {
	const refusal =
		"This server already holds RabbitMail data. A server that joins a cluster starts empty and receives a copy, so move the old database and stored mail away first";
	const file = sqliteFilename(config.databaseUrl) as string;

	if (await Bun.file(file).exists()) {
		const existing = new Database(file, { readonly: true });
		try {
			const row = existing.query("SELECT COUNT(*) AS tables FROM sqlite_master WHERE type = 'table'").get() as { tables: number };
			if (row.tables > 0) throw new Error(refusal);
		} finally {
			existing.close();
		}
	}

	if (config.storage.driver === "filesystem") {
		const stored = await readdir(config.storage.path).catch(() => []);
		if (stored.some((name) => name !== "lost+found")) throw new Error(refusal);
	}
}

function sharedOf(config: ServerConfig): SharedSettings {
	const storage = config.storage;
	return {
		hostname: config.smtpHostname,
		storage:
			storage.driver === "filesystem"
				? { driver: "filesystem" }
				: {
						driver: "s3",
						bucket: storage.bucket,
						...(storage.accessKeyId && { accessKeyId: storage.accessKeyId }),
						...(storage.secretAccessKey && { secretAccessKey: storage.secretAccessKey }),
						...(storage.sessionToken && { sessionToken: storage.sessionToken }),
						...(storage.endpoint && { endpoint: storage.endpoint }),
						...(storage.region && { region: storage.region }),
					},
	};
}

function storagePlace(storage: SharedStorage): string {
	return storage.driver === "filesystem" ? "its own disk" : `the S3 bucket ${storage.bucket}${storage.endpoint ? ` at ${storage.endpoint}` : ""}`;
}

export function applyShared(config: ServerConfig, shared: SharedSettings): void {
	if (shared.hostname.toLowerCase() !== config.smtpHostname.toLowerCase()) {
		throw new Error(
			`This server is set up as ${config.smtpHostname} but the cluster runs as ${shared.hostname}. Set MAIL_HOSTNAME to ${shared.hostname} on this server and start it again`,
		);
	}

	const own = sharedOf(config).storage;

	if (config.storageFromEnvironment) {
		if (storagePlace(own) !== storagePlace(shared.storage)) {
			throw new Error(
				`This server keeps stored mail on ${storagePlace(own)} but the cluster keeps it on ${storagePlace(shared.storage)}. Remove the storage settings from this server so it takes them from the cluster, or set the same ones`,
			);
		}
		return;
	}

	config.storage =
		shared.storage.driver === "s3"
			? shared.storage
			: { driver: "filesystem", path: config.storage.driver === "filesystem" ? config.storage.path : filesystemStoragePath() };
}

export async function fetchShared(id: string, identity: Identity, roster: Roster, timeout = Infinity): Promise<SharedSettings> {
	const probe = new Mesh({ id, identity, roster });
	const deadline = Date.now() + timeout;
	await probe.start();
	try {
		for (let attempt = 0; ; attempt += 1) {
			if (Date.now() > deadline) throw new ClusterError("timeout", "No server of the cluster handed over its settings in time");
			for (const peer of probe.status().peers) {
				if (!peer.connected) continue;
				try {
					const shared = sharedSettings(JSON.parse(decoder.decode(await probe.request(peer.id, SHARED_REQUEST, undefined, { timeout: 5000 }))));
					if (shared) return shared;
				} catch {}
			}
			if (attempt % 20 === 19) console.warn("RabbitMail cluster is still waiting for another server to hand over its settings");
			await sleep(500);
		}
	} finally {
		await probe.stop().catch(() => undefined);
	}
}

async function removeLocalData(config: ServerConfig): Promise<void> {
	const file = sqliteFilename(config.databaseUrl) as string;
	for (const path of [file, `${file}-wal`, `${file}-shm`]) await rm(path, { force: true });
	if (!config.credentialKey) await rm(config.credentialKeyPath, { force: true });
}

export async function clusterNodeId(settings: ClusterSettings): Promise<string> {
	await mkdir(settings.directory, { recursive: true, mode: 0o700 });
	return await nodeId(settings);
}

export class ClusterRuntime {
	readonly id: string;
	readonly database: SQL;
	readonly blobStore: BlobStore | undefined;
	readonly credentialKey: Uint8Array;
	readonly #config: ServerConfig;
	readonly #settings: ClusterSettings;
	readonly #version: string;
	readonly #mesh: Mesh;
	readonly #node: ClusterNode;
	readonly #store: SqliteLogStore;
	readonly #connection: Database;
	readonly #blobs: ClusterBlobs | undefined;
	readonly #tunnel: MeshTunnel;
	readonly #local = new Map<string, LocalService>();
	readonly #gates: NetServer[] = [];
	readonly #entryPath: string;
	readonly #doorPath: string;
	readonly #forcePath: string;
	readonly #front: Web;
	#application: ClusterApplication | undefined;
	#server: ReturnType<typeof Bun.serve> | undefined;
	#door: ReturnType<typeof Bun.serve> | undefined;
	#web: WebListener | undefined;
	#ticker: ReturnType<typeof setInterval> | undefined;
	#watcher: ReturnType<typeof setInterval> | undefined;
	#flusher: ReturnType<typeof setInterval> | undefined;
	#flushing = false;
	#flushedMark = 0;
	#sharedFrom: string | null = null;
	#stopped = false;

	private constructor(parts: {
		id: string;
		config: ServerConfig;
		settings: ClusterSettings;
		version: string;
		database: SQL;
		connection: Database;
		mesh: Mesh;
		node: ClusterNode;
		store: SqliteLogStore;
		blobs: ClusterBlobs | undefined;
		credentialKey: Uint8Array;
	}) {
		this.id = parts.id;
		this.#config = parts.config;
		this.#settings = parts.settings;
		this.#version = parts.version;
		this.database = parts.database;
		this.#connection = parts.connection;
		this.#mesh = parts.mesh;
		this.#node = parts.node;
		this.#store = parts.store;
		this.#blobs = parts.blobs;
		this.blobStore = parts.blobs ? new ClusterBlobStore(parts.blobs) : undefined;
		this.credentialKey = parts.credentialKey;
		this.#entryPath = join(parts.settings.directory, "entry.sock");
		this.#doorPath = join(parts.settings.directory, "door.sock");
		this.#forcePath = join(parts.settings.directory, FORCE_LEADER_FILE);
		this.#tunnel = new MeshTunnel({
			mesh: parts.mesh,
			connected: (member) => parts.mesh.status().peers.some((peer) => peer.id === member && peer.connected),
			accept: (from, request) => {
				if (!isServer(parts.node, from)) throw new ClusterError("refused", "Only servers of the cluster pass connections on");
				const local = this.#local.get(request.service);
				if (!local) {
					throw new ClusterError("not_leader", "This server does not lead the cluster", { leaderId: this.#node.status().leaderId });
				}
				return {
					target: local.target,
					...(local.proxied && request.address !== null && "port" in local.target && { preface: proxyPreface(request.address, local.target.port) }),
				};
			},
		});
		this.#front = new Web();
		this.#front.use(clientAddress(parts.config));
		this.#front.use(async (context) => await this.#forward(context.req, getClientIp(context)));
	}

	static async start(config: ServerConfig, version: string): Promise<ClusterRuntime> {
		const settings = config.cluster;
		if (!settings) throw new Error("The cluster is not turned on");
		await mkdir(settings.directory, { recursive: true, mode: 0o700 });
		const id = await nodeId(settings);
		const identity = await loadIdentity(join(settings.directory, "identity.json"), id);
		const rosterPath = join(settings.directory, "roster.json");
		let roster = await readRoster(rosterPath);
		let joined = roster !== undefined;
		let joining = settings.joining;

		if (settings.reset) {
			joining = roster !== undefined && settings.joining;
			if (joining) await removeLocalData(config);
			writeClusterSettings(settings.directory, { enabled: true, ...(settings.address && { address: settings.address }), ...(joining && { joining }) });
		}

		if (!roster && settings.join) {
			await requireEmpty(config);
			console.log(`RabbitMail is joining the cluster as ${id}`);
			roster = await joinCluster({ code: settings.join, id, identity, ...(settings.address ? { address: settings.address } : { port: settings.port }) });
			settings.address ??= roster.members.find((member) => member.id === id)?.address;
			writeClusterSettings(settings.directory, { enabled: true, ...(settings.address && { address: settings.address }), joining: true });
			await writeRoster(rosterPath, roster);
			joined = true;
			joining = true;
		}

		if (roster && joining) {
			const shared = await fetchShared(id, identity, roster);
			applyShared(config, shared);
			writeSharedSettings(settings.directory, shared);
			writeClusterSettings(settings.directory, { enabled: true, ...(settings.address && { address: settings.address }) });
		}

		const mesh = new Mesh({
			id,
			identity,
			listen: { port: settings.port, hostname: settings.host },
			...(roster && { roster }),
			onEvent: (event) => {
				if (event.type === "roster") void writeRoster(rosterPath, event.roster).catch(() => undefined);
				if (event.type === "rejected") console.warn(`RabbitMail cluster was turned away by ${event.id ?? "another server"}: ${event.reason}`);
			},
		});
		const database = await createDatabase(config.databaseUrl);
		const connection = new Database(sqliteFilename(config.databaseUrl) as string);
		const store = new SqliteLogStore({
			database: connection,
			exclude: ["rabbitmail_schema_migrations"],
			synchronous: "normal",
			blobs: config.storage.driver === "filesystem",
		});
		const node = new ClusterNode({
			id,
			store,
			transport: mesh.transport,
			...(settings.address && { address: settings.address }),
			fingerprint: identity.fingerprint,
			bootstrap: !joined,
			confirmTimeout: 15_000,
			onEvent: (event) => {
				if (event.type === "role") console.log(`RabbitMail cluster: this server is now ${event.role}`);
				if (event.type === "degraded") {
					console.warn(
						event.degraded
							? "RabbitMail cluster: no other server holds a copy right now, so changes are kept on this server alone"
							: "RabbitMail cluster: a second server holds a copy again",
					);
				}
				if (event.type === "halted") {
					console.error("RabbitMail cluster stopped after a failure and restarts", event.error);
					setTimeout(() => process.exit(RESTART_EXIT_CODE), 100);
				}
			},
		});
		await node.start();
		mesh.attach(node);
		await mesh.start();
		await store.migrate(async () => {
			await initializeDatabase(database);
		});
		const ticker = setInterval(() => void node.tick().catch(() => undefined), 25);
		const credentialKey = await ClusterRuntime.#credentialKey(config, mesh, joined);
		mesh.handle(KEY_REQUEST, (from) => {
			if (!isServer(node, from)) throw new ClusterError("refused", "Only servers of the cluster receive the credential key");
			return credentialKey;
		});
		mesh.handle(INFO_REQUEST, () => encoder.encode(JSON.stringify({ version })));
		mesh.handle(SHARED_REQUEST, (from) => {
			if (!isServer(node, from)) throw new ClusterError("refused", "Only servers of the cluster receive its settings");
			return encoder.encode(JSON.stringify(sharedOf(config)));
		});
		let blobs: ClusterBlobs | undefined;

		if (config.storage.driver === "filesystem") {
			blobs = new ClusterBlobs({
				directory: config.storage.path,
				node,
				mesh,
				index: store.blobs,
				onError: (error) => console.warn("RabbitMail cluster could not copy a file and tries again", error instanceof Error ? error.message : error),
			});
			await blobs.start();
		}

		const runtime = new ClusterRuntime({ id, config, settings, version, database, connection, mesh, node, store, blobs, credentialKey });
		runtime.#ticker = ticker;
		await runtime.#listen();
		console.log(`RabbitMail cluster server ${id} listening for other servers on ${settings.host}:${settings.port}`);
		return runtime;
	}

	static async #credentialKey(config: ServerConfig, mesh: Mesh, joined: boolean): Promise<Uint8Array> {
		if (config.credentialKey || !joined || (await Bun.file(config.credentialKeyPath).exists())) {
			return await loadOrCreateCredentialKey(config.credentialKey, config.credentialKeyPath);
		}

		for (let attempt = 0; ; attempt += 1) {
			for (const peer of mesh.status().peers) {
				if (!peer.connected) continue;
				try {
					const key = await mesh.request(peer.id, KEY_REQUEST, undefined, { timeout: 5000 });
					if (key.byteLength !== 32) continue;
					await writeCredentialKey(config.credentialKeyPath, key);
					return new Uint8Array(key);
				} catch {}
			}
			if (attempt % 20 === 19) console.warn("RabbitMail cluster is still waiting for another server to hand over the credential key");
			await sleep(500);
		}
	}

	refreshWeb(): void {
		void this.#web?.refresh();
	}

	get leading(): boolean {
		return this.#node.status().role === "leader";
	}

	async untilLeading(): Promise<void> {
		while (!this.#stopped) {
			const status = this.#node.status();
			if (status.role === "leader" && status.leaseValid) return;
			await sleep(50);
		}
		return await new Promise<never>(() => undefined);
	}

	async untilLost(): Promise<void> {
		while (!this.#stopped && this.#node.status().role === "leader") {
			await sleep(50);
		}
	}

	activate(application: ClusterApplication): void {
		this.#application = application;
		this.#door = Bun.serve({
			unix: this.#doorPath,
			fetch: (request, server) => {
				const client = request.headers.get(CLIENT_HEADER);
				if (isStream(request)) server.timeout(request, 0);
				return this.#handle(request, {
					requestIP: () => (client ? { address: client, family: isIPv6(client) ? "IPv6" : "IPv4", port: 0 } : null),
					timeout: () => undefined,
				});
			},
		});
		void chmod(this.#doorPath, 0o600).catch(() => undefined);
		this.#local.set("http", { target: { path: this.#doorPath }, proxied: false });
		for (const [name, port] of Object.entries(application.services)) {
			this.#local.set(name, { target: { port, host: "127.0.0.1" }, proxied: true });
		}
	}

	deactivate(): void {
		this.#application = undefined;
		this.#local.clear();
	}

	async settle(mark: number): Promise<void> {
		if (this.#store.mark() === mark) return;
		const entry = await this.#store.flush(mark);
		if (entry) await this.#node.confirm(entry.index, entry.term);
	}

	guard<T extends object>(target: T): T {
		return new Proxy(target, {
			get: (object, property) => {
				const value = Reflect.get(object, property, object) as unknown;
				if (typeof value !== "function") return value;
				return (...parameters: unknown[]): unknown => {
					const mark = this.#store.mark();
					const result = (value as (...items: unknown[]) => unknown).apply(object, parameters);
					if (!(result instanceof Promise)) return result;
					return result.then(async (settled: unknown) => {
						await this.settle(mark);
						return settled;
					});
				};
			},
		});
	}

	async view(): Promise<ClusterView> {
		const status = this.#node.status();
		const mesh = this.#mesh.status();
		const versions = new Map<string, string>([[this.id, this.#version]]);
		await Promise.all(
			mesh.peers
				.filter((peer) => peer.connected)
				.map(async (peer) => {
					try {
						const info = JSON.parse(decoder.decode(await this.#mesh.request(peer.id, INFO_REQUEST, undefined, { timeout: 1500 }))) as { version?: unknown };
						if (typeof info.version === "string") versions.set(peer.id, info.version);
					} catch {}
				}),
		);
		return {
			id: this.id,
			role: status.role,
			leaderId: status.leaderId,
			term: status.term,
			degraded: status.degraded,
			address: this.#settings.address ?? status.config.members.find((member) => member.id === this.id)?.address ?? null,
			port: this.#settings.port,
			lastIndex: status.lastIndex,
			commitIndex: status.commitIndex,
			files: this.#blobs ? await this.#blobs.status() : null,
			members: status.members.map((member) => {
				const peer = mesh.peers.find((item) => item.id === member.id);
				const self = member.id === this.id;
				return {
					id: member.id,
					kind: member.kind,
					voter: member.voter,
					address: member.address ?? null,
					self,
					leader: member.id === status.leaderId,
					connected: self || Boolean(peer?.connected),
					roundTripMs: peer?.roundTrip ?? null,
					behind: member.matchIndex === undefined || member.kind === "witness" ? null : Math.max(0, status.lastIndex - member.matchIndex),
					lastSeenMs: member.lastSeen ?? null,
					clockOffsetMs: member.clockOffset ?? null,
					version: member.kind === "witness" ? null : (versions.get(member.id) ?? null),
				};
			}),
		};
	}

	createJoinCode(): string {
		const address = this.#settings.address ?? this.#node.status().config.members.find((member) => member.id === this.id)?.address;
		if (!address) {
			throw new ClusterError("invalid", "This server has no address the other servers reach it at. Set RABBITMAIL_CLUSTER_ADDRESS and restart");
		}
		return this.#mesh.createJoinCode({ address });
	}

	get locked(): boolean {
		return this.#settings.locked;
	}

	async turnOff(): Promise<void> {
		const status = this.#node.status();
		if (this.#settings.locked) throw new ClusterError("invalid", "The cluster is turned on with RABBITMAIL_CLUSTER, so it is turned off there as well");
		if (status.role !== "leader" || status.config.members.length !== 1) {
			throw new ClusterError("invalid", "Remove the other servers first. A cluster is turned off on the last server that is left");
		}
		const files = this.#blobs ? await this.#blobs.status() : null;
		if (files && (!files.adopted || files.queued > 0)) throw new ClusterError("not_ready", "The stored mail is still being recorded");
		await this.#flush();
		writeClusterSettings(this.#settings.directory, { enabled: false });
	}

	async removeMember(id: string): Promise<void> {
		if (id === this.id) throw new ClusterError("invalid", "Hand the lead to another server before you remove this one");
		await this.#node.removeMember(id);
	}

	async transferLeadership(id?: string): Promise<void> {
		await this.#node.transferLeadership(id);
	}

	async handOver(): Promise<void> {
		const status = this.#node.status();
		const others = status.members.filter((member) => member.kind === "node" && member.id !== this.id);
		if (status.role !== "leader" || others.length === 0) return;
		await Promise.race([this.#node.transferLeadership().catch(() => undefined), sleep(3000)]);
	}

	async stop(): Promise<void> {
		if (this.#stopped) return;
		await this.#flush();
		this.#stopped = true;
		if (this.#watcher) clearInterval(this.#watcher);
		if (this.#flusher) clearInterval(this.#flusher);
		for (const gate of this.#gates) gate.close();
		this.#tunnel.stop();
		await this.#server?.stop(true);
		await this.#web?.stop();
		await this.#door?.stop(true);
		await this.#blobs?.stop().catch(() => undefined);
		if (this.#ticker) clearInterval(this.#ticker);
		await this.#node.stop().catch(() => undefined);
		await this.#mesh.stop().catch(() => undefined);
		this.#store.close();
		this.#connection.close();
		await rm(this.#entryPath, { force: true }).catch(() => undefined);
		await rm(this.#doorPath, { force: true }).catch(() => undefined);
	}

	async #listen(): Promise<void> {
		const config = this.#config;
		await rm(this.#entryPath, { force: true });
		await rm(this.#doorPath, { force: true });
		const entry = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => void this.#route("http", socket, null));
		await new Promise<void>((resolve, reject) => {
			entry.once("error", reject);
			entry.listen(this.#entryPath, () => resolve());
		});
		await chmod(this.#entryPath, 0o600);
		this.#gates.push(entry);
		const trusted = config.proxyProtocolTrusted.length > 0 ? addressMatcher(config.proxyProtocolTrusted) : undefined;
		const services: Array<{ name: string; hostname: string; port: number }> = [];
		if (config.smtpEnabled) services.push({ name: "smtp", hostname: config.smtpHost, port: config.smtpPort });
		if (config.smtpSubmissionEnabled && config.smtpOutboundEnabled) {
			services.push({ name: "submission", hostname: config.smtpSubmissionHost, port: config.smtpSubmissionPort });
			if (config.smtpSubmissionTlsPort !== null) {
				services.push({ name: "submissions", hostname: config.smtpSubmissionHost, port: config.smtpSubmissionTlsPort });
			}
		}
		if (config.imapEnabled) services.push({ name: "imap", hostname: config.imapHost, port: config.imapPort });

		for (const service of services) {
			const gate = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
				const address = plainAddress(socket.remoteAddress);
				void this.#route(service.name, socket, trusted?.(address) ? null : address);
			});
			await new Promise<void>((resolve, reject) => {
				gate.once("error", reject);
				gate.listen(service.port, service.hostname, () => resolve());
			});
			this.#gates.push(gate);
		}

		const serve = (request: Request, server: ReturnType<typeof Bun.serve>): Response | Promise<Response> => {
			if (isStream(request)) server.timeout(request, 0);
			return this.#application ? this.#handle(request, server) : this.#front.handleBun(request, server);
		};
		this.#server = Bun.serve({ hostname: config.host, port: config.port, fetch: serve });
		console.log(`RabbitMail Server listening on http://${this.#server.hostname}:${this.#server.port}`);

		if (config.https) {
			this.#web = new WebListener({
				...config.https,
				primary: config.smtpHostname,
				fetch: serve,
				certificates: new CertificateRepository(this.database, new SecretCipher(this.credentialKey)),
				log: (message) => console.log(message),
			});
			await this.#web.start();
		}

		this.#watcher = setInterval(() => void this.#watch().catch(() => undefined), 2000);
		this.#watcher.unref();
		this.#flusher = setInterval(() => void this.#flush(), 25);
	}

	async #flush(): Promise<void> {
		if (this.#flushing || this.#stopped || this.#node.status().role !== "leader") return;
		const mark = this.#store.mark();
		if (mark === this.#flushedMark) return;
		this.#flushing = true;
		try {
			await this.#store.flush(this.#flushedMark);
			this.#flushedMark = mark;
		} catch {
		} finally {
			this.#flushing = false;
		}
	}

	async #refreshShared(): Promise<void> {
		const leader = this.#node.status().leaderId;
		if (!leader || leader === this.id || leader === this.#sharedFrom) return;
		const shared = sharedSettings(JSON.parse(decoder.decode(await this.#mesh.request(leader, SHARED_REQUEST, undefined, { timeout: 5000 }))));
		if (!shared) return;
		this.#sharedFrom = leader;
		if (JSON.stringify(shared) === JSON.stringify(readSharedSettings(this.#settings.directory))) return;
		const driver = this.#config.storage.driver;
		try {
			applyShared(this.#config, shared);
		} catch (error) {
			console.warn(`RabbitMail cluster: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		writeSharedSettings(this.#settings.directory, shared);
		if (this.#config.storage.driver !== driver) {
			console.log("RabbitMail cluster: where stored mail is kept changed, so this server restarts");
			setTimeout(() => process.exit(RESTART_EXIT_CODE), 100);
		}
	}

	async #watch(): Promise<void> {
		await this.#refreshShared().catch(() => undefined);
		if (!(await Bun.file(this.#forcePath).exists())) return;
		await rm(this.#forcePath, { force: true });
		console.warn("RabbitMail cluster: this server was told to lead without asking the others");
		await this.#node.forceLeader();
	}

	async #handle(request: Request, server: unknown): Promise<Response> {
		const application = this.#application;
		if (!application) return unavailable("The cluster has no leader right now");
		if (SAFE_METHODS.has(request.method)) return await application.fetch(request, server);
		const mark = this.#store.mark();
		const response = await application.fetch(request, server);
		try {
			await this.settle(mark);
		} catch (error) {
			console.warn("RabbitMail cluster could not confirm a change", error instanceof Error ? error.message : error);
			return unavailable(
				"The other servers did not confirm the change in time. It is kept on this server and may still be applied, so check before you try again",
			);
		}
		return response;
	}

	async #forward(request: Request, client: string | undefined): Promise<Response> {
		const deadline = Date.now() + LEADER_WAIT_MS;
		for (;;) {
			if (this.#application)
				return await this.#handle(request, {
					requestIP: () => (client ? { address: client, family: isIPv6(client) ? "IPv6" : "IPv4", port: 0 } : null),
					timeout: () => undefined,
				});
			const leader = this.#node.status().leaderId;
			if (leader && leader !== this.id) break;
			if (Date.now() >= deadline || this.#stopped) return unavailable("The cluster has no leader right now");
			await sleep(100);
		}

		const headers = new Headers(request.headers);
		for (const name of HOP_HEADERS) headers.delete(name);
		headers.delete("x-forwarded-for");
		headers.delete(CLIENT_HEADER);
		if (client) headers.set(CLIENT_HEADER, client);
		const withBody = !SAFE_METHODS.has(request.method) && request.body !== null;

		try {
			const upstream = await fetch(request.url, {
				method: request.method,
				headers,
				...(withBody && { body: request.body }),
				redirect: "manual",
				signal: request.signal,
				unix: this.#entryPath,
				decompress: false,
				timeout: false,
			} as RequestInit);
			const answer = new Headers(upstream.headers);
			for (const name of HOP_HEADERS) answer.delete(name);
			return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: answer });
		} catch (error) {
			if (request.signal.aborted) return new Response(null, { status: 499 });
			console.warn("RabbitMail cluster could not reach the leading server", error instanceof Error ? error.message : error);
			return unavailable("The leading server did not answer. Try again");
		}
	}

	async #route(service: string, socket: Socket, address: string | null): Promise<void> {
		socket.on("error", () => socket.destroy());
		const deadline = Date.now() + LEADER_WAIT_MS;

		for (;;) {
			if (socket.destroyed || this.#stopped) {
				socket.destroy();
				return;
			}
			const local = this.#local.get(service);
			if (local) {
				try {
					const upstream = await connectTarget(local.target, 5000);
					if (local.proxied && address !== null && "port" in local.target) upstream.write(proxyPreface(address, local.target.port));
					upstream.on("error", () => {
						upstream.destroy();
						socket.destroy();
					});
					socket.on("close", () => upstream.destroy());
					upstream.on("close", () => socket.destroy());
					socket.pipe(upstream);
					upstream.pipe(socket);
					socket.resume();
				} catch {
					socket.destroy();
				}
				return;
			}
			const leader = this.#node.status().leaderId;
			if (leader && leader !== this.id) {
				try {
					await this.#tunnel.connect(leader, { service, address }, socket);
					return;
				} catch {}
			}
			if (Date.now() >= deadline) {
				socket.destroy();
				return;
			}
			await sleep(100);
		}
	}
}
