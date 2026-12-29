import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clusterEnabled, loadServerConfig } from "../src/config.ts";
import { applyShared } from "../src/cluster/runtime.ts";
import { isClusterAddress, readClusterSettings, readSharedSettings, writeClusterSettings, writeSharedSettings } from "../src/cluster/settings.ts";

const NAMES = [
	"RABBITMAIL_CLUSTER",
	"RABBITMAIL_CLUSTER_ADDRESS",
	"RABBITMAIL_CLUSTER_JOIN",
	"RABBITMAIL_CLUSTER_DIRECTORY",
	"RABBITMAIL_CREDENTIAL_KEY_PATH",
	"RABBITMAIL_DATABASE_URL",
	"RABBITMAIL_STORAGE_DRIVER",
	"RABBITMAIL_STORAGE_PATH",
	"S3_BUCKET",
	"S3_ENDPOINT",
];
const before = new Map<string, string | undefined>();
let folder = "";
let directory = "";

beforeEach(() => {
	for (const name of NAMES) {
		before.set(name, Bun.env[name]);
		delete Bun.env[name];
	}

	folder = mkdtempSync(join(tmpdir(), "rabbitmail-cluster-settings-"));
	directory = join(folder, "cluster");
	Bun.env.RABBITMAIL_CREDENTIAL_KEY_PATH = join(folder, "credential.key");
	Bun.env.RABBITMAIL_DATABASE_URL = `sqlite://${join(folder, "rabbitmail.db")}`;
	Bun.env.RABBITMAIL_STORAGE_PATH = join(folder, "blobs");
});

afterEach(() => {
	for (const name of NAMES) {
		const value = before.get(name);

		if (value === undefined) {
			delete Bun.env[name];
		} else {
			Bun.env[name] = value;
		}
	}

	rmSync(folder, { recursive: true, force: true });
});

describe("whether the cluster is on", () => {
	test("a server without a choice runs on its own and lets the console decide", () => {
		expect(clusterEnabled()).toBe(false);
		const config = loadServerConfig();
		expect(config.cluster).toBeUndefined();
		expect(config.clusterSetup).toMatchObject({ directory, locked: false, port: 8026, address: undefined });
	});

	test("the choice made in the console is read back with its address", () => {
		writeClusterSettings(directory, { enabled: true, address: "203.0.113.10:8026" });
		expect(clusterEnabled()).toBe(true);
		expect(loadServerConfig().cluster).toMatchObject({ address: "203.0.113.10:8026", locked: false, reset: false, joining: false });

		Bun.env.RABBITMAIL_CLUSTER_ADDRESS = "mail-1.example.com:9000";
		expect(loadServerConfig().cluster?.address).toBe("mail-1.example.com:9000");

		writeClusterSettings(directory, { enabled: false });
		expect(clusterEnabled()).toBe(false);
	});

	test("the environment decides when it names a choice", () => {
		writeClusterSettings(directory, { enabled: true, address: "203.0.113.10:8026" });
		Bun.env.RABBITMAIL_CLUSTER = "false";
		expect(clusterEnabled()).toBe(false);
		expect(loadServerConfig().clusterSetup.locked).toBe(true);

		writeClusterSettings(directory, { enabled: false });
		Bun.env.RABBITMAIL_CLUSTER = "true";
		expect(loadServerConfig().cluster).toMatchObject({ locked: true });
	});

	test("a join code alone turns the cluster on", () => {
		Bun.env.RABBITMAIL_CLUSTER_JOIN = "cj1example";
		expect(loadServerConfig().cluster).toMatchObject({ join: "cj1example", address: undefined, locked: false });
		Bun.env.RABBITMAIL_CLUSTER = "false";
		expect(loadServerConfig().cluster).toBeUndefined();
	});

	test("a join code that is still set does not turn a cluster back on that the console turned off", () => {
		Bun.env.RABBITMAIL_CLUSTER_JOIN = "cj1example";
		writeClusterSettings(directory, { enabled: false });
		expect(clusterEnabled()).toBe(false);
	});

	test("a damaged or foreign settings file counts as no choice", () => {
		writeClusterSettings(directory, { enabled: true });
		writeFileSync(join(directory, "settings.json"), '{"enabled":"yes"');
		expect(readClusterSettings(directory)).toBeUndefined();
		writeFileSync(join(directory, "settings.json"), JSON.stringify({ enabled: true, address: "no port", reset: "true", joining: true }));
		expect(readClusterSettings(directory)).toEqual({ enabled: true, joining: true });
	});

	test("an address is a host and a port", () => {
		for (const address of ["203.0.113.10:8026", "mail-1.example.com:1", "[2001:db8::1]:65535"]) expect(isClusterAddress(address)).toBe(true);
		for (const address of ["203.0.113.10", "mail.example.com:0", "mail.example.com:65536", "http://mail.example.com:8026", " a:1", 8026]) {
			expect(isClusterAddress(address)).toBe(false);
		}
	});
});

describe("storage settings from the cluster", () => {
	const shared = {
		hostname: "mail.example.com",
		storage: { driver: "s3" as const, bucket: "mail", endpoint: "https://s3.example.com", accessKeyId: "id", secretAccessKey: "secret" },
	};

	test("a server that names no storage of its own takes the one the cluster handed over", () => {
		writeClusterSettings(directory, { enabled: true });
		writeSharedSettings(directory, shared);
		const config = loadServerConfig();
		expect(config.storageFromEnvironment).toBe(false);
		expect(config.storage).toEqual(shared.storage);
	});

	test("it keeps that storage after the cluster is turned off", () => {
		writeClusterSettings(directory, { enabled: false });
		writeSharedSettings(directory, shared);
		expect(loadServerConfig().storage).toEqual(shared.storage);
	});

	test("storage named in the environment wins", () => {
		writeClusterSettings(directory, { enabled: true });
		writeSharedSettings(directory, shared);
		Bun.env.RABBITMAIL_STORAGE_DRIVER = "filesystem";
		const config = loadServerConfig();
		expect(config.storageFromEnvironment).toBe(true);
		expect(config.storage).toEqual({ driver: "filesystem", path: join(folder, "blobs") });
	});

	test("local storage handed over keeps the path of this server", () => {
		writeClusterSettings(directory, { enabled: true });
		writeSharedSettings(directory, { hostname: "mail.example.com", storage: { driver: "filesystem" } });
		expect(loadServerConfig().storage).toEqual({ driver: "filesystem", path: join(folder, "blobs") });
	});

	test("a file that names no usable storage is ignored", () => {
		writeClusterSettings(directory, { enabled: true });
		writeFileSync(join(directory, "shared.json"), JSON.stringify({ hostname: "mail.example.com", storage: { driver: "s3" } }));
		expect(readSharedSettings(directory)).toBeUndefined();
		expect(loadServerConfig().storage.driver).toBe("filesystem");
	});

	test("a joining server takes the storage of the cluster and keeps its own when both name the same place", () => {
		const bare = loadServerConfig();
		applyShared(bare, { ...shared, hostname: bare.smtpHostname.toUpperCase() });
		expect(bare.storage).toEqual(shared.storage);

		Bun.env.RABBITMAIL_STORAGE_DRIVER = "s3";
		Bun.env.S3_BUCKET = "mail";
		Bun.env.S3_ENDPOINT = "https://s3.example.com";
		const named = loadServerConfig();
		applyShared(named, { ...shared, hostname: named.smtpHostname });
		expect(named.storage).toEqual({ driver: "s3", bucket: "mail", endpoint: "https://s3.example.com" });
	});

	test("a joining server with another hostname or another place for stored mail is refused", () => {
		const bare = loadServerConfig();
		expect(() => applyShared(bare, shared)).toThrow(/Set MAIL_HOSTNAME to mail.example.com/u);

		Bun.env.RABBITMAIL_STORAGE_DRIVER = "filesystem";
		const local = loadServerConfig();
		expect(() => applyShared(local, { ...shared, hostname: local.smtpHostname })).toThrow(/the cluster keeps it on the S3 bucket mail/u);

		Bun.env.RABBITMAIL_STORAGE_DRIVER = "s3";
		Bun.env.S3_BUCKET = "other";
		const other = loadServerConfig();
		expect(() => applyShared(other, { ...shared, hostname: other.smtpHostname })).toThrow(/S3 bucket other/u);
	});
});
