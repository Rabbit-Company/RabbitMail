import { MIN_CERTIFICATE_VALIDITY_MS, type MxCertificateResult } from "@rabbitmail/smtp";
import type { MxCertificateCheck } from "../database/transport-security-repository.ts";

export interface MxCertificateStatusOptions {
	validForMs?: number;
	invalidForMs?: number;
	minimumValidityMs?: number;
	ready?: Promise<unknown>;
	now?: () => number;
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
	readonly #entries = new Map<string, Entry>();
	readonly #pending = new Map<string, Promise<MxCertificateResult>>();

	constructor(probe: (host: string) => Promise<MxCertificateResult>, options: MxCertificateStatusOptions = {}) {
		this.#probe = probe;
		this.#validForMs = options.validForMs ?? 6 * 60 * 60 * 1000;
		this.#invalidForMs = options.invalidForMs ?? 15 * 60 * 1000;
		this.#minimumValidityMs = options.minimumValidityMs ?? MIN_CERTIFICATE_VALIDITY_MS;
		this.#now = options.now ?? Date.now;
		this.#ready = options.ready ?? Promise.resolve();
	}

	async check(hosts: string[]): Promise<{ valid: boolean; detail: string | null }> {
		await this.#ready;
		const results = await Promise.all([...new Set(hosts.map((host) => host.toLowerCase()))].map((host) => this.#result(host)));
		const failed = results.find((result): result is Extract<MxCertificateResult, { valid: false }> => !result.valid);

		if (failed) {
			return { valid: false, detail: failed.reason };
		}

		const expiresAt = Math.min(...results.map((result) => (result.valid ? result.expiresAt.valueOf() : Infinity)));
		return { valid: true, detail: `Every MX host offers a trusted certificate, valid until ${new Date(expiresAt).toISOString().slice(0, 10)}` };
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
