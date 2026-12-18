import { X509Certificate, createPrivateKey } from "node:crypto";
import { certificateInfo, needsRenewal } from "./certificate.ts";
import { AcmeClient, generateAccountKey, type AcmeAccount } from "./client.ts";

export interface CertificateMaterial {
	cert: string;
	key: string;
}

export interface StoredAcmeAccount extends AcmeAccount {
	directoryUrl: string;
}

export interface CertificateStore {
	loadCertificate(): Promise<CertificateMaterial | null>;
	saveCertificate(material: CertificateMaterial): Promise<void>;
	loadAccount(): Promise<StoredAcmeAccount | null>;
	saveAccount(account: StoredAcmeAccount): Promise<void>;
}

export interface CertificateManagerOptions {
	hostname: string;
	directoryUrl: string;
	store: CertificateStore;
	email?: string;
	ca?: string;
	checkIntervalMs?: number;
	retryDelaysMs?: number[];
	publishChallenge?: (token: string, answer: string | null) => Promise<void>;
	onCertificate: (material: CertificateMaterial) => void;
	log?: (message: string) => void;
}

export interface CertificateStatus {
	hostname: string;
	state: "working" | "ready" | "failed";
	notAfter: string | null;
	error: string | null;
	nextAttemptAt: string | null;
}

const DEFAULT_RETRY_DELAYS = [5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000, 6 * 60 * 60_000];

export class CertificateManager {
	readonly #options: CertificateManagerOptions;
	readonly #challenges = new Map<string, string>();
	#timer: Timer | null = null;
	#failures = 0;
	#running: Promise<void> | null = null;
	#notAfter: Date | null = null;
	#applied: string | null = null;
	#stopped = false;
	#error: string | null = null;
	#nextAttemptAt: Date | null = null;

	constructor(options: CertificateManagerOptions) {
		this.#options = options;
	}

	get notAfter(): Date | null {
		return this.#notAfter;
	}

	get status(): CertificateStatus {
		return {
			hostname: this.#options.hostname,
			state: this.#error !== null && !this.#running ? "failed" : this.#notAfter ? "ready" : "working",
			notAfter: this.#notAfter?.toISOString() ?? null,
			error: this.#running ? null : this.#error,
			nextAttemptAt: this.#error !== null && !this.#running ? (this.#nextAttemptAt?.toISOString() ?? null) : null,
		};
	}

	challengeResponse(token: string): string | null {
		return this.#challenges.get(token) ?? null;
	}

	async start(): Promise<void> {
		await this.#loadExisting();
		this.#schedule(0);
	}

	retry(): void {
		if (!this.#running && !this.#stopped) {
			this.#failures = 0;
			this.#schedule(0);
		}
	}

	stop(): void {
		this.#stopped = true;
		this.#clearTimer();
	}

	#clearTimer(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
	}

	#schedule(delayMs: number): void {
		this.#clearTimer();

		if (this.#stopped) {
			return;
		}

		this.#nextAttemptAt = new Date(Date.now() + delayMs);
		this.#timer = setTimeout(() => {
			this.#running ??= this.#check().finally(() => {
				this.#running = null;
			});
		}, delayMs);
		this.#timer.unref();
	}

	async #loadExisting(): Promise<boolean> {
		try {
			const stored = await this.#options.store.loadCertificate();

			if (!stored) {
				return false;
			}

			const info = certificateInfo(stored.cert);

			if (
				!info.domains.includes(this.#options.hostname) ||
				info.notAfter.valueOf() <= Date.now() ||
				!new X509Certificate(stored.cert).checkPrivateKey(createPrivateKey(stored.key))
			) {
				return false;
			}

			this.#notAfter = info.notAfter;
			this.#apply(stored);
			return !needsRenewal(info, [this.#options.hostname]);
		} catch {
			return false;
		}
	}

	async #check(): Promise<void> {
		const interval = this.#options.checkIntervalMs ?? 12 * 60 * 60_000;

		if (await this.#loadExisting()) {
			this.#failures = 0;
			this.#error = null;
			this.#schedule(interval);
			return;
		}

		try {
			await this.#issue();
			this.#failures = 0;
			this.#error = null;
			this.#schedule(interval);
		} catch (error) {
			const delays = this.#options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
			const delay = delays[Math.min(this.#failures, delays.length - 1)] ?? 6 * 60 * 60_000;
			this.#failures += 1;
			this.#error = error instanceof Error ? error.message : "Unknown error";
			this.#options.log?.(`Could not get a certificate for ${this.#options.hostname}: ${this.#error}. Trying again in ${Math.round(delay / 60_000)} minutes`);
			this.#schedule(delay);
		}
	}

	async #account(client: AcmeClient): Promise<void> {
		const { directoryUrl, email, store } = this.#options;
		const stored = await store.loadAccount();

		if (stored && stored.directoryUrl === directoryUrl && stored.url && stored.key) {
			await client.useAccount({ url: stored.url, key: stored.key });
			return;
		}

		const account = await client.createAccount(await generateAccountKey(), email ? [email] : []);
		await store.saveAccount({ ...account, directoryUrl });
	}

	async #issue(): Promise<void> {
		const { hostname, directoryUrl, ca, store } = this.#options;
		this.#options.log?.(`Requesting a certificate for ${hostname}`);
		const client = new AcmeClient({
			directoryUrl,
			...(ca && { fetch: (input: string, init: RequestInit) => fetch(input, { ...init, tls: { ca } } as RequestInit) }),
		});
		await this.#account(client);
		const issued = await client.issueCertificate({
			domains: [hostname],
			setChallenge: async (challenge) => {
				this.#challenges.set(challenge.token, challenge.keyAuthorization);
				await this.#options.publishChallenge?.(challenge.token, challenge.keyAuthorization);
			},
			clearChallenge: async (challenge) => {
				this.#challenges.delete(challenge.token);
				await this.#options.publishChallenge?.(challenge.token, null);
			},
		});

		if (this.#stopped) {
			return;
		}

		const material = { cert: issued.certificate, key: issued.privateKey };
		await store.saveCertificate(material);
		this.#notAfter = certificateInfo(material.cert).notAfter;
		this.#options.log?.(`Got a certificate for ${hostname}, valid until ${this.#notAfter.toISOString().slice(0, 10)}`);
		this.#apply(material);
	}

	#apply(material: CertificateMaterial): void {
		if (this.#stopped || this.#applied === material.cert) {
			return;
		}

		this.#applied = material.cert;
		this.#options.onCertificate(material);
	}
}
