import { resolveTxt } from "node:dns/promises";
import { httpsGet, HttpsGetError } from "./https-get.ts";

export type MtaStsMode = "enforce" | "testing" | "none";

export interface MtaStsPolicy {
	id: string;
	mode: MtaStsMode;
	mx: string[];
	maxAge: number;
}

export interface CachedMtaStsPolicy extends MtaStsPolicy {
	domain: string;
	fetchedAt: number;
	expiresAt: number;
}

export interface MtaStsPolicyStore {
	get(domain: string): Promise<CachedMtaStsPolicy | null>;
	put(policy: CachedMtaStsPolicy): Promise<void>;
}

export interface MtaStsFetchOptions {
	allowPrivateHosts: boolean;
	timeoutMs: number;
	ca?: string[];
	address?: string;
	port?: number;
}

export interface MtaStsResolverOptions {
	store?: MtaStsPolicyStore;
	allowPrivateHosts?: boolean;
	timeoutMs?: number;
	lookupRecord?: (domain: string) => Promise<string | null>;
	fetchPolicy?: (domain: string) => Promise<string>;
	now?: () => number;
}

const MAX_POLICY_BYTES = 64 * 1024;
const MAX_AGE_LIMIT = 31_557_600;
const STORE_ENTRIES = 10_000;

export class MtaStsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MtaStsError";
	}
}

export function parseMtaStsRecord(records: string[][]): string | null {
	const candidates = records.map((parts) => parts.join("")).filter((value) => /^v=STSv1(?:;|\s|$)/u.test(value));

	if (candidates.length !== 1) {
		return null;
	}

	const id = (candidates[0] as string)
		.split(";")
		.map((field) => field.trim())
		.find((field) => field.startsWith("id="))
		?.slice(3);

	return id && /^[A-Za-z0-9]{1,32}$/u.test(id) ? id : null;
}

export function parseMtaStsPolicy(text: string): Omit<MtaStsPolicy, "id"> {
	const fields = new Map<string, string[]>();

	for (const line of text.split(/\r?\n/u)) {
		if (line.trim() === "") {
			continue;
		}

		const separator = line.indexOf(":");

		if (separator < 1) {
			throw new MtaStsError("The MTA-STS policy has a malformed line");
		}

		const key = line.slice(0, separator).trim();
		const value = line.slice(separator + 1).trim();
		fields.set(key, [...(fields.get(key) ?? []), value]);
	}

	const single = (key: string) => {
		const values = fields.get(key);
		return values?.length === 1 ? values[0] : undefined;
	};
	const mode = single("mode");
	const maxAge = Number(single("max_age"));
	const mx = (fields.get("mx") ?? []).map((pattern) => pattern.toLowerCase().replace(/\.$/u, ""));

	if (single("version") !== "STSv1") {
		throw new MtaStsError("The MTA-STS policy has no valid version");
	}

	if (mode !== "enforce" && mode !== "testing" && mode !== "none") {
		throw new MtaStsError("The MTA-STS policy has no valid mode");
	}

	if (!/^\d{1,10}$/u.test(single("max_age") ?? "") || maxAge > MAX_AGE_LIMIT) {
		throw new MtaStsError("The MTA-STS policy has no valid max_age");
	}

	if (mode !== "none" && (mx.length === 0 || mx.some((pattern) => !/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(pattern)))) {
		throw new MtaStsError("The MTA-STS policy has no valid mx lines");
	}

	return { mode, mx, maxAge };
}

export function mxMatchesPolicy(host: string, patterns: string[]): boolean {
	const name = host.toLowerCase().replace(/\.$/u, "");

	return patterns.some((pattern) => {
		if (!pattern.startsWith("*.")) {
			return name === pattern;
		}

		const parent = pattern.slice(2);
		const dot = name.indexOf(".");
		return dot > 0 && name.slice(dot + 1) === parent;
	});
}

export async function fetchMtaStsPolicy(domain: string, options: MtaStsFetchOptions): Promise<string> {
	const hostname = `mta-sts.${domain}`;
	const response = await httpsGet(`https://${hostname}/.well-known/mta-sts.txt`, {
		allowPrivateHosts: options.allowPrivateHosts,
		timeoutMs: options.timeoutMs,
		maxBytes: MAX_POLICY_BYTES,
		accept: "text/plain",
		...(options.ca && { ca: options.ca }),
		...(options.address && { address: options.address }),
		...(options.port && { port: options.port }),
	}).catch((error: unknown) => {
		if (error instanceof HttpsGetError && error.message.includes("too large")) {
			throw new MtaStsError(`The MTA-STS policy of ${domain} is too large`);
		}

		throw error;
	});

	if (response.status !== 200) {
		throw new MtaStsError(`${hostname} answered ${response.status}`);
	}

	if (!(response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/plain")) {
		throw new MtaStsError(`The MTA-STS policy of ${domain} is not served as text/plain`);
	}

	return new TextDecoder("utf-8", { fatal: true }).decode(response.body);
}

async function lookupMtaStsRecord(domain: string): Promise<string | null> {
	try {
		return parseMtaStsRecord(await resolveTxt(`_mta-sts.${domain}`));
	} catch (error) {
		const code = (error as { code?: string }).code;

		if (code === "ENODATA" || code === "ENOTFOUND") {
			return null;
		}

		throw error;
	}
}

export class MemoryMtaStsPolicyStore implements MtaStsPolicyStore {
	readonly #entries = new Map<string, CachedMtaStsPolicy>();

	async get(domain: string): Promise<CachedMtaStsPolicy | null> {
		return this.#entries.get(domain) ?? null;
	}

	async put(policy: CachedMtaStsPolicy): Promise<void> {
		this.#entries.delete(policy.domain);
		this.#entries.set(policy.domain, policy);

		if (this.#entries.size > STORE_ENTRIES) {
			this.#entries.delete(this.#entries.keys().next().value as string);
		}
	}
}

export class MtaStsResolver {
	readonly #store: MtaStsPolicyStore;
	readonly #lookupRecord: (domain: string) => Promise<string | null>;
	readonly #fetchPolicy: (domain: string) => Promise<string>;
	readonly #now: () => number;

	constructor(options: MtaStsResolverOptions = {}) {
		this.#store = options.store ?? new MemoryMtaStsPolicyStore();
		this.#lookupRecord = options.lookupRecord ?? lookupMtaStsRecord;
		this.#fetchPolicy =
			options.fetchPolicy ??
			((domain) => fetchMtaStsPolicy(domain, { allowPrivateHosts: options.allowPrivateHosts ?? false, timeoutMs: options.timeoutMs ?? 15_000 }));
		this.#now = options.now ?? Date.now;
	}

	async policyFor(rawDomain: string): Promise<MtaStsPolicy | null> {
		const domain = rawDomain.toLowerCase().replace(/\.$/u, "");
		const now = this.#now();
		const stored = await this.#store.get(domain);
		const cached = stored && stored.expiresAt > now ? stored : null;
		let id: string | null;

		try {
			id = await this.#lookupRecord(domain);
		} catch {
			return cached;
		}

		if (!id || cached?.id === id) {
			return cached;
		}

		try {
			const policy = parseMtaStsPolicy(await this.#fetchPolicy(domain));
			const fresh: CachedMtaStsPolicy = { ...policy, id, domain, fetchedAt: now, expiresAt: now + policy.maxAge * 1000 };
			await this.#store.put(fresh);
			return fresh;
		} catch {
			return cached;
		}
	}
}
