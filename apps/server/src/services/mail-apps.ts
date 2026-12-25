import { CertificateManager, type CertificateMaterial, type CertificateStatus, type CertificateStore } from "@rabbitmail/acme";
import type { MailAppService } from "@rabbitmail/edge-link";
import type { RuntimeServerSettings } from "../database/server-settings-repository.ts";
import type { EdgeManager } from "./edge-manager.ts";
import type { DaneRotation } from "@rabbitmail/smtp";

export interface MailAppsOptions {
	defaultHost: string;
	directoryUrl: string;
	store: CertificateStore;
	edges: Pick<EdgeManager, "setMailAppPorts" | "publishChallenge">;
	ca?: string;
	log?: (message: string) => void;
	daneRotation?: DaneRotation;
}

export interface MailAppsView {
	host: string;
	defaultHost: string;
	certificate: CertificateStatus | null;
	ownCertificateExpiresAt: string | null;
}

export function publicHostname(value: unknown): value is string {
	return typeof value === "string" && value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/u.test(value);
}

export class MailApps {
	readonly #options: MailAppsOptions;
	#ports: Partial<Record<MailAppService, number>> = {};
	#relay = false;
	#host: string;
	#manager: CertificateManager | null = null;
	#managerKey = "";
	#material: CertificateMaterial | undefined;

	constructor(options: MailAppsOptions) {
		this.#options = options;
		this.#host = options.defaultHost;
	}

	get host(): string {
		return this.#host;
	}

	get automatic(): boolean {
		return this.#manager !== null;
	}

	tls(): CertificateMaterial | undefined {
		return this.#material;
	}

	usePorts(ports: Partial<Record<MailAppService, number>>): void {
		this.#ports = ports;
		this.#updateRelay();
	}

	#updateRelay(): void {
		this.#options.edges.setMailAppPorts(this.#relay && Object.keys(this.#ports).length > 0 ? this.#ports : null);
	}

	async apply(settings: Pick<RuntimeServerSettings, "mailAppHost" | "mailAppsThroughEdges" | "automaticCertificate" | "certificateEmail">): Promise<void> {
		this.#host = settings.mailAppHost || this.#options.defaultHost;
		const relay = settings.mailAppsThroughEdges ?? false;

		if (relay !== this.#relay) {
			this.#relay = relay;
			this.#updateRelay();
		}

		const hostname = this.#host.toLowerCase();
		const email = settings.certificateEmail || undefined;
		const key = settings.automaticCertificate && publicHostname(hostname) ? `${hostname} ${email ?? ""}` : "";

		if (key === this.#managerKey) {
			return;
		}

		this.#managerKey = key;
		this.#manager?.stop();
		this.#manager = null;
		this.#material = undefined;

		if (!key) {
			return;
		}

		const manager = new CertificateManager({
			hostname,
			directoryUrl: this.#options.directoryUrl,
			store: this.#options.store,
			...(email && { email }),
			...(this.#options.ca && { ca: this.#options.ca }),
			...(this.#options.log && { log: this.#options.log }),
			...(!this.#options.daneRotation && { reuseKeyOnRenewal: true }),
			...(this.#options.daneRotation && {
				beforeActivate: (current: CertificateMaterial | null, next: CertificateMaterial) => this.#options.daneRotation!.beforeActivate(current, next),
				afterActivate: (current: CertificateMaterial | null, next: CertificateMaterial) => this.#options.daneRotation!.afterActivate(current, next),
				reconcile: (current: CertificateMaterial) => this.#options.daneRotation!.ensureCurrent(current),
			}),
			publishChallenge: (token, answer) => this.#options.edges.publishChallenge(token, answer),
			onCertificate: (material) => {
				if (this.#manager === manager) {
					this.#material = material;
				}
			},
		});
		this.#manager = manager;
		await manager.start();
	}

	challengeResponse(token: string): string | null {
		return this.#manager?.challengeResponse(token) ?? null;
	}

	certificateStatus(): CertificateStatus | null {
		return this.#manager?.status ?? null;
	}

	retryCertificate(): boolean {
		this.#manager?.retry();
		return this.#manager !== null;
	}

	get defaultHost(): string {
		return this.#options.defaultHost;
	}

	stop(): void {
		this.#manager?.stop();
	}
}
