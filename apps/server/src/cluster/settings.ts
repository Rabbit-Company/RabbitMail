import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StoredClusterSettings {
	enabled: boolean;
	address?: string;
	reset?: boolean;
	joining?: boolean;
}

export type SharedStorage =
	| { driver: "filesystem" }
	| {
			driver: "s3";
			bucket: string;
			accessKeyId?: string;
			secretAccessKey?: string;
			sessionToken?: string;
			endpoint?: string;
			region?: string;
	  };

export interface SharedSettings {
	hostname: string;
	storage: SharedStorage;
}

export const CLUSTER_ADDRESS_PATTERN = /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]{1,253}):\d{1,5}$/iu;

const SETTINGS_FILE = "settings.json";
const SHARED_FILE = "shared.json";

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function writeJson(directory: string, name: string, value: unknown): void {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, name);
	const draft = `${path}.${process.pid}.tmp`;
	writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
	renameSync(draft, path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

export function isClusterAddress(value: unknown): value is string {
	if (typeof value !== "string" || !CLUSTER_ADDRESS_PATTERN.test(value)) {
		return false;
	}

	const port = Number(value.slice(value.lastIndexOf(":") + 1));
	return port >= 1 && port <= 65535;
}

export function readClusterSettings(directory: string): StoredClusterSettings | undefined {
	const value = readJson(join(directory, SETTINGS_FILE));

	if (!isRecord(value) || typeof value.enabled !== "boolean") {
		return undefined;
	}

	return {
		enabled: value.enabled,
		...(isClusterAddress(value.address) && { address: value.address }),
		...(value.reset === true && { reset: true }),
		...(value.joining === true && { joining: true }),
	};
}

export function writeClusterSettings(directory: string, settings: StoredClusterSettings): void {
	writeJson(directory, SETTINGS_FILE, settings);
}

export function sharedStorage(value: unknown): SharedStorage | undefined {
	if (!isRecord(value)) {
		return undefined;
	}

	if (value.driver === "filesystem") {
		return { driver: "filesystem" };
	}

	const bucket = text(value.bucket);

	if (value.driver !== "s3" || !bucket) {
		return undefined;
	}

	const accessKeyId = text(value.accessKeyId);
	const secretAccessKey = text(value.secretAccessKey);
	const sessionToken = text(value.sessionToken);
	const endpoint = text(value.endpoint);
	const region = text(value.region);

	return {
		driver: "s3",
		bucket,
		...(accessKeyId && { accessKeyId }),
		...(secretAccessKey && { secretAccessKey }),
		...(sessionToken && { sessionToken }),
		...(endpoint && { endpoint }),
		...(region && { region }),
	};
}

export function sharedSettings(value: unknown): SharedSettings | undefined {
	if (!isRecord(value)) {
		return undefined;
	}

	const hostname = text(value.hostname);
	const storage = sharedStorage(value.storage);
	return hostname && storage ? { hostname, storage } : undefined;
}

export function readSharedSettings(directory: string): SharedSettings | undefined {
	return sharedSettings(readJson(join(directory, SHARED_FILE)));
}

export function writeSharedSettings(directory: string, settings: SharedSettings): void {
	writeJson(directory, SHARED_FILE, settings);
}
