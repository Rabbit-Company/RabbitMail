import { resolveMx } from "node:dns/promises";
import { MIN_CERTIFICATE_VALIDITY_MS, mxMatchesPolicy, type MxCertificateResult } from "@rabbitmail/smtp";
import type { MxCertificateCheck } from "../database/transport-security-repository.ts";

export interface MxCertificateStatusOptions {
	validForMs?: number;
	invalidForMs?: number;
	minimumValidityMs?: number;
	ready?: Promise<unknown>;
	lookupMx?: (domain: string) => Promise<string[]>;
	now?: () => number;
}

type MxLookup = { hosts: string[] } | { error: string };

interface MxEntry {
	lookup: MxLookup;
	nextCheckAt: number;
}

async function publishedMx(domain: string): Promise<string[]> {
	try {
		return (await resolveMx(domain)).map((record) => record.exchange.toLowerCase().replace(/\.$/u, "")).filter(Boolean);
	} catch (error) {
		if ((error as { code?: string }).code === "ENODATA" || (error as { code?: string }).code === "ENOTFOUND") {
			return [];
		}

		throw error;
	}
}

interface Entry {
	result: MxCertificateResult;
	nextCheckAt: number;
	failedAt?: number;
}

export class MxCertificateStatus implements MxCertificateCheck {
	readonly #probe: (host: string) => Promise<MxCertificateResult>;
	readonly #validForMs: number;
	readonly #invalidForMs: number;
	readonly #minimumValidityMs: number;
	readonly #now: () => number;
	readonly #ready: Promise<unknown>;
	readonly #lookupMx: (domain: string) => Promise<string[]>;
	readonly #mx = new Map<string, MxEntry>();
	readonly #mxPending = new Map<string, Promise<MxLookup>>();
	readonly #entries = new Map<string, Entry>();
	readonly #pending = new Map<string, Promise<MxCertificateResult>>();

	constructor(probe: (host: string) => Promise<MxCertificateResult>, options: MxCertificateStatusOptions = {}) {
		this.#probe = probe;
		this.#validForMs = options.validForMs ?? 6 * 60 * 60 * 1000;
		this.#invalidForMs = options.invalidForMs ?? 15 * 60 * 1000;
		this.#minimumValidityMs = options.minimumValidityMs ?? MIN_CERTIFICATE_VALIDITY_MS;
		this.#now = options.now ?? Date.now;
		this.#ready = options.ready ?? Promise.resolve();
		this.#lookupMx = options.lookupMx ?? publishedMx;
	}

	async check(domain: string, hosts: string[]): Promise<{ valid: boolean; detail: string | null }> {
		await this.#ready;
		const patterns = hosts.map((host) => host.toLowerCase());
		const lookup = await this.#mxLookup(domain.toLowerCase());

		if ("error" in lookup) {
			return { valid: false, detail: lookup.error };
		}

		if (lookup.hosts.length === 0) {
			return { valid: false, detail: `${domain} publishes no MX record` };
		}

		const foreign = lookup.hosts.find((host) => !mxMatchesPolicy(host, patterns));

		if (foreign) {
			return { valid: false, detail: `The MX record ${foreign} is not one of this server's MX hosts (${patterns.join(", ")})` };
		}

		const results = await Promise.all([...new Set(hosts.map((host) => host.toLowerCase()))].map((host) => this.#result(host)));
		const failed = results.find((result): result is Extract<MxCertificateResult, { valid: false }> => !result.valid);

		if (failed) {
			return { valid: false, detail: failed.reason };
		}

		const expiresAt = Math.min(...results.map((result) => (result.valid ? result.expiresAt.valueOf() : Infinity)));
		return { valid: true, detail: `Every MX host offers a trusted certificate, valid until ${new Date(expiresAt).toISOString().slice(0, 10)}` };
	}

	async probe(host: string): Promise<boolean> {
		await this.#ready;
		return (await this.#result(host.toLowerCase())).valid;
	}

	async #mxLookup(domain: string): Promise<MxLookup> {
		const entry = this.#mx.get(domain);

		if (!entry) {
			return this.#refreshMx(domain);
		}

		if (this.#now() >= entry.nextCheckAt) {
			void this.#refreshMx(domain);
		}

		return entry.lookup;
	}

	#refreshMx(domain: string): Promise<MxLookup> {
		const pending = this.#mxPending.get(domain);

		if (pending) {
			return pending;
		}

		const lookup = this.#lookupMx(domain)
			.then((hosts): MxLookup => ({ hosts }))
			.catch((): MxLookup => this.#mx.get(domain)?.lookup ?? { error: `The MX records of ${domain} could not be looked up` })
			.then((result) => {
				this.#mx.set(domain, { lookup: result, nextCheckAt: this.#now() + this.#invalidForMs });
				return result;
			})
			.finally(() => this.#mxPending.delete(domain));
		this.#mxPending.set(domain, lookup);
		return lookup;
	}

	async #result(host: string): Promise<MxCertificateResult> {
		const entry = this.#entries.get(host);

		if (!entry) {
			return this.#refresh(host);
		}

		if (this.#now() >= entry.nextCheckAt) {
			void this.#refresh(host);
		}

		return entry.result;
	}

	#record(host: string, result: MxCertificateResult): MxCertificateResult {
		const now = this.#now();
		const previous = this.#entries.get(host);

		if (result.valid) {
			this.#entries.set(host, { result, nextCheckAt: now + this.#validForMs });
			return result;
		}

		const lasting = previous?.result.valid && previous.result.expiresAt.valueOf() - now >= this.#minimumValidityMs;

		if (previous && lasting && previous.failedAt === undefined) {
			this.#entries.set(host, { result: previous.result, nextCheckAt: now + this.#invalidForMs, failedAt: now });
			return previous.result;
		}

		this.#entries.set(host, { result, nextCheckAt: now + this.#invalidForMs });
		return result;
	}

	#refresh(host: string): Promise<MxCertificateResult> {
		const pending = this.#pending.get(host);

		if (pending) {
			return pending;
		}

		const probe = this.#probe(host)
			.catch((error: unknown): MxCertificateResult => ({ valid: false, reason: `${host}: ${error instanceof Error ? error.message : String(error)}` }))
			.then((result) => this.#record(host, result))
			.finally(() => this.#pending.delete(host));
		this.#pending.set(host, probe);
		return probe;
	}
}
