import { spawn } from "node:child_process";
import { parseDnsServer } from "./dns-client.ts";

export interface PublishedTlsa {
	digest: string;
	ttl: number;
}

export interface TlsaPublisher {
	list(hostname: string): Promise<PublishedTlsa[]>;
	add(hostname: string, digest: string): Promise<void>;
	remove(hostname: string, digest: string): Promise<void>;
}

export function tlsaName(hostname: string): string {
	if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(hostname) || hostname.length > 247) {
		throw new TypeError("DANE MX hostname is invalid");
	}
	return `_25._tcp.${hostname}`;
}

function validDigest(digest: string): void {
	if (!/^[a-f0-9]{64}$/u.test(digest)) throw new TypeError("DANE key digest is invalid");
}

interface CloudflareRecord {
	id: string;
	name?: string;
	ttl: number;
	content?: string;
	data?: { usage?: number; selector?: number; matching_type?: number; certificate?: string };
}

function cloudflareDigest(record: CloudflareRecord): string | null {
	const data = record.data;
	if (data?.usage === 3 && data.selector === 1 && data.matching_type === 1 && /^[a-f0-9]{64}$/iu.test(data.certificate ?? "")) {
		return data.certificate!.toLowerCase();
	}
	return /^3\s+1\s+1\s+([a-f0-9]{64})$/iu.exec(record.content?.trim() ?? "")?.[1]?.toLowerCase() ?? null;
}

export class CloudflareTlsaPublisher implements TlsaPublisher {
	constructor(
		private readonly zoneId: string,
		private readonly token: string,
		private readonly endpoint = "https://api.cloudflare.com/client/v4",
		private readonly fetcher: typeof fetch = fetch,
	) {
		if (!/^[a-f0-9]{32}$/iu.test(zoneId) || !token) throw new TypeError("Cloudflare DANE configuration is invalid");
	}

	async #request(path: string, method = "GET", body?: unknown): Promise<{ result: unknown; result_info?: { total_pages?: number } }> {
		const response = await this.fetcher(`${this.endpoint}/zones/${this.zoneId}/dns_records${path}`, {
			method,
			headers: { Authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(15_000),
		});
		const data = (await response.json()) as {
			success?: boolean;
			errors?: Array<{ message?: string }>;
			result: unknown;
			result_info?: { total_pages?: number };
		};
		if (!response.ok || !data.success) throw new Error(`Cloudflare DNS update failed: ${data.errors?.[0]?.message ?? response.status}`);
		return data;
	}

	async #records(hostname: string): Promise<CloudflareRecord[]> {
		const name = tlsaName(hostname);
		const records: CloudflareRecord[] = [];
		for (let page = 1; page <= 100; page += 1) {
			const answer = await this.#request(`?type=TLSA&name=${encodeURIComponent(name)}&per_page=100&page=${page}`);
			if (!Array.isArray(answer.result)) throw new Error("Cloudflare returned invalid DNS records");
			records.push(...(answer.result as CloudflareRecord[]).filter((record) => record.name?.replace(/\.$/u, "").toLowerCase() === name));
			if (page >= (answer.result_info?.total_pages ?? 1)) return records;
		}
		throw new Error("Cloudflare returned too many TLSA records");
	}

	async list(hostname: string): Promise<PublishedTlsa[]> {
		return (await this.#records(hostname)).flatMap((record) => {
			const digest = cloudflareDigest(record);
			return digest ? [{ digest, ttl: record.ttl === 1 ? 300 : record.ttl }] : [];
		});
	}

	async add(hostname: string, digest: string): Promise<void> {
		validDigest(digest);
		if ((await this.list(hostname)).some((record) => record.digest === digest)) return;
		await this.#request("", "POST", {
			type: "TLSA",
			name: tlsaName(hostname),
			ttl: 300,
			proxied: false,
			data: { usage: 3, selector: 1, matching_type: 1, certificate: digest },
			comment: "Managed by RabbitMail DANE",
		});
	}

	async remove(hostname: string, digest: string): Promise<void> {
		validDigest(digest);
		for (const record of await this.#records(hostname)) {
			if (cloudflareDigest(record) === digest) {
				await this.#request(`/${encodeURIComponent(record.id)}`, "DELETE");
			}
		}
	}
}

export interface Rfc2136Options {
	server: string;
	zone: string;
	keyFile: string;
	ttl?: number;
	lookup: (hostname: string) => Promise<PublishedTlsa[]>;
	run?: (input: string, keyFile: string) => Promise<void>;
}

async function runNsupdate(input: string, keyFile: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = spawn("nsupdate", ["-v", "-k", keyFile], { stdio: ["pipe", "ignore", "pipe"] });
		let error = "";
		child.stderr.setEncoding("utf8").on("data", (part: string) => {
			error += part.slice(0, 1000);
		});
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`RFC 2136 DNS update failed: ${error.trim() || code}`))));
		child.stdin.end(input);
	});
}

export class Rfc2136TlsaPublisher implements TlsaPublisher {
	readonly #options: Rfc2136Options;
	constructor(options: Rfc2136Options) {
		const zone = options.zone.toLowerCase().replace(/\.$/u, "");
		tlsaName(`mx.${zone}`);
		if (!options.keyFile || !options.keyFile.startsWith("/")) throw new TypeError("RFC 2136 TSIG key file must be an absolute path");
		this.#options = { ...options, zone };
	}

	list(hostname: string): Promise<PublishedTlsa[]> {
		this.#name(hostname);
		return this.#options.lookup(hostname);
	}

	#name(hostname: string): string {
		const name = tlsaName(hostname);
		if (!name.endsWith(`.${this.#options.zone}`)) throw new TypeError("MX hostname is outside the configured RFC 2136 zone");
		return name;
	}

	async #update(command: string): Promise<void> {
		const server = parseDnsServer(this.#options.server);
		await (this.#options.run ?? runNsupdate)(`server ${server.host} ${server.port}\nzone ${this.#options.zone}\n${command}\nsend\n`, this.#options.keyFile);
	}

	async add(hostname: string, digest: string): Promise<void> {
		validDigest(digest);
		if ((await this.list(hostname)).some((record) => record.digest === digest)) return;
		const ttl = this.#options.ttl ?? 300;
		if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw new TypeError("RFC 2136 TLSA TTL must be between 60 and 86400 seconds");
		await this.#update(`update add ${this.#name(hostname)}. ${ttl} IN TLSA 3 1 1 ${digest}`);
	}

	async remove(hostname: string, digest: string): Promise<void> {
		validDigest(digest);
		if (!(await this.list(hostname)).some((record) => record.digest === digest)) return;
		await this.#update(`update delete ${this.#name(hostname)}. TLSA 3 1 1 ${digest}`);
	}
}
