import {
	CertificateManager as AcmeCertificateManager,
	type CertificateStore as AcmeCertificateStore,
	type KeyInput,
	type StoredAccount,
	type StoredCertificate,
} from "@rabbit-company/acme";

export interface CertificateMaterial {
	cert: string;
	key: string;
}

export interface StoredAcmeAccount {
	directoryUrl: string;
	url: string;
	key: string | JsonWebKey;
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
	log?: (message: string) => void;
}

export interface CertificateStatus {
	hostname: string;
	state: "working" | "ready" | "failed";
	notAfter: string | null;
	error: string | null;
	nextAttemptAt: string | null;
}

function pemKey(key: KeyInput): string {
	if (typeof key !== "string") throw new TypeError("Certificate private keys must be PEM text");
	return key;
}

function toMaterial(certificate: StoredCertificate): CertificateMaterial {
	return { cert: certificate.certificate, key: pemKey(certificate.privateKey) };
}

function fromMaterial(material: CertificateMaterial | null | undefined): StoredCertificate | null {
	return material ? { certificate: material.cert, privateKey: material.key } : null;
}

function adaptStore(store: CertificateStore): AcmeCertificateStore {
	return {
		loadCertificate: async () => fromMaterial(await store.loadCertificate()),
		saveCertificate: (certificate) => store.saveCertificate(toMaterial(certificate)),
		loadAccount: async () => {
			const account = await store.loadAccount();
			return account?.url && account.key && account.directoryUrl ? { directoryUrl: account.directoryUrl, url: account.url, key: account.key } : null;
		},
		saveAccount: (account: StoredAccount) => store.saveAccount({ directoryUrl: account.directoryUrl, url: account.url, key: account.key }),
		...(store.loadPendingCertificate && { loadPendingCertificate: async () => fromMaterial(await store.loadPendingCertificate?.()) }),
		...(store.savePendingCertificate && { savePendingCertificate: (certificate: StoredCertificate) => store.savePendingCertificate!(toMaterial(certificate)) }),
		...(store.clearPendingCertificate && { clearPendingCertificate: () => store.clearPendingCertificate!() }),
	};
}

export class CertificateManager {
	readonly #hostname: string;
	readonly #challenges = new Map<string, string>();
	readonly #manager: AcmeCertificateManager;

	constructor(options: CertificateManagerOptions) {
		const { beforeActivate, afterActivate, reconcile, publishChallenge, ca } = options;
		if (beforeActivate && (!options.store.loadPendingCertificate || !options.store.savePendingCertificate || !options.store.clearPendingCertificate)) {
			throw new Error("DANE rotation requires persistent pending certificate storage");
		}

		this.#hostname = options.hostname;
		this.#manager = new AcmeCertificateManager({
			identifiers: [options.hostname],
			directoryUrl: options.directoryUrl,
			termsOfServiceAgreed: true,
			store: adaptStore(options.store),
			userAgent: "RabbitMail",
			...(options.email && { contact: [options.email] }),
			...(ca && { fetch: (input: string, init: RequestInit) => fetch(input, { ...init, tls: { ca } } as RequestInit) }),
			...(options.checkIntervalMs && { checkInterval: options.checkIntervalMs }),
			...(options.retryDelaysMs && { retryDelays: options.retryDelaysMs }),
			...(options.reuseKeyOnRenewal && { reuseKey: true }),
			...(options.log && { log: options.log }),
			setChallenge: async (challenge) => {
				if (challenge.type !== "http-01") return;
				this.#challenges.set(challenge.token, challenge.keyAuthorization);
				await publishChallenge?.(challenge.token, challenge.keyAuthorization);
			},
			clearChallenge: async (challenge) => {
				if (challenge.type !== "http-01") return;
				this.#challenges.delete(challenge.token);
				await publishChallenge?.(challenge.token, null);
			},
			onCertificate: (certificate) => options.onCertificate(toMaterial(certificate)),
			...(beforeActivate && { beforeActivate: (next, current) => beforeActivate(current ? toMaterial(current) : null, toMaterial(next)) }),
			...(afterActivate && { afterActivate: (next, previous) => afterActivate(previous ? toMaterial(previous) : null, toMaterial(next)) }),
			...(reconcile && { reconcile: (current) => reconcile(toMaterial(current)) }),
		});
	}

	get notAfter(): Date | null {
		return this.#manager.status.notAfter;
	}

	get status(): CertificateStatus {
		const { state, notAfter, error, nextCheckAt } = this.#manager.status;
		const failed = state === "failed";

		return {
			hostname: this.#hostname,
			state: failed ? "failed" : notAfter ? "ready" : "working",
			notAfter: notAfter?.toISOString() ?? null,
			error: failed ? error : null,
			nextAttemptAt: failed ? (nextCheckAt?.toISOString() ?? null) : null,
		};
	}

	challengeResponse(token: string): string | null {
		return this.#challenges.get(token) ?? null;
	}

	start(): Promise<void> {
		return this.#manager.start();
	}

	retry(): void {
		this.#manager.retry();
	}

	stop(): void {
		this.#manager.stop();
	}
}
