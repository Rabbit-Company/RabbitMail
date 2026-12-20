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
	loadPendingCertificate?(): Promise<CertificateMaterial | null>;
	savePendingCertificate?(material: CertificateMaterial): Promise<void>;
	clearPendingCertificate?(): Promise<void>;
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
	beforeActivate?: (current: CertificateMaterial | null, next: CertificateMaterial) => Promise<void>;
	afterActivate?: (current: CertificateMaterial | null, next: CertificateMaterial) => Promise<void>;
	reconcile?: (current: CertificateMaterial) => Promise<void>;
	reuseKeyOnRenewal?: boolean;
	issue?: () => Promise<CertificateMaterial>;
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
		const fresh = await this.#loadExisting();

		try {
			const resumed = await this.#resumePending();
			if (!resumed && fresh) {
				const current = await this.#options.store.loadCertificate();
				if (current) await this.#options.reconcile?.(current);
			} else if (!resumed) await this.#issue();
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

	async #resumePending(): Promise<boolean> {
		if (!this.#options.beforeActivate) return false;
		const pending = await this.#options.store.loadPendingCertificate?.();
		if (!pending) return false;
		if ((await this.#options.store.loadCertificate())?.cert === pending.cert) {
			await this.#options.store.clearPendingCertificate?.();
			return false;
		}
		const info = certificateInfo(pending.cert);
		if (
			!info.domains.includes(this.#options.hostname) ||
			info.notAfter.valueOf() <= Date.now() ||
			!new X509Certificate(pending.cert).checkPrivateKey(createPrivateKey(pending.key))
		) {
			await this.#options.store.clearPendingCertificate?.();
			return false;
		}
		await this.#activate(pending);
		return true;
	}

	async #activate(next: CertificateMaterial): Promise<void> {
		const { store, beforeActivate, afterActivate } = this.#options;
		const current = await store.loadCertificate();
		if (beforeActivate) {
			if (!store.savePendingCertificate || !store.clearPendingCertificate || !store.loadPendingCertificate) {
				throw new Error("DANE rotation requires persistent pending certificate storage");
			}
			await store.savePendingCertificate(next);
			await beforeActivate(current, next);
		}
		if (this.#stopped) return;
		await store.saveCertificate(next);
		this.#notAfter = certificateInfo(next.cert).notAfter;
		this.#apply(next);
		await store.clearPendingCertificate?.();
		if (afterActivate) {
			try {
				await afterActivate(current, next);
			} catch (error) {
				this.#options.log?.(`Could not clean up the old DANE record: ${error instanceof Error ? error.message : String(error)}`);
			}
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
		let existingPrivateKey: string | undefined;
		if (this.#options.reuseKeyOnRenewal) {
			const current = await store.loadCertificate();
			if (current) {
				try {
					if (certificateInfo(current.cert).domains.includes(hostname)) {
						const certificate = new X509Certificate(current.cert);
						if (!certificate.checkPrivateKey(createPrivateKey(current.key))) throw new Error("The stored certificate and private key do not match");
						existingPrivateKey = current.key;
					}
				} catch (error) {
					throw new Error(`Cannot safely reuse the current SMTP certificate key: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}
		this.#options.log?.(`Requesting a certificate for ${hostname}`);
		const client = new AcmeClient({
			directoryUrl,
			...(ca && { fetch: (input: string, init: RequestInit) => fetch(input, { ...init, tls: { ca } } as RequestInit) }),
		});
		if (!this.#options.issue) await this.#account(client);
		const issued = this.#options.issue
			? await this.#options.issue().then(({ cert, key }) => ({ certificate: cert, privateKey: key }))
			: await client.issueCertificate({
					domains: [hostname],
					...(existingPrivateKey && { existingPrivateKey }),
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
		const certificate = new X509Certificate(material.cert);
		if (!certificateInfo(material.cert).domains.includes(hostname) || !certificate.checkPrivateKey(createPrivateKey(material.key))) {
			throw new Error("The issued certificate does not match its hostname and private key");
		}
		if (existingPrivateKey && !certificate.checkPrivateKey(createPrivateKey(existingPrivateKey))) {
			throw new Error("The renewed certificate changed the SMTP key, so its DANE TLSA record would no longer match");
		}
		await this.#activate(material);
		if (this.#stopped) return;
		this.#options.log?.(`Got a certificate for ${hostname}, valid until ${certificateInfo(material.cert).notAfter.toISOString().slice(0, 10)}`);
	}

	#apply(material: CertificateMaterial): void {
		if (this.#stopped || this.#applied === material.cert) {
			return;
		}

		this.#applied = material.cert;
		this.#options.onCertificate(material);
	}
}
