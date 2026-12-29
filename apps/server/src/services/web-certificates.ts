import { resolve4, resolve6 } from "node:dns/promises";
import { CertificateManager, type CertificateStatus, type CertificateStore } from "@rabbitmail/acme";

export const WEB_NAME_PREFIXES = ["mta-sts", "autoconfig", "openpgpkey"] as const;

export interface WebCertificateView {
	hostname: string;
	state: "waiting" | "working" | "ready" | "failed";
	notAfter: string | null;
	error: string | null;
	nextAttemptAt: string | null;
}

export interface WebCertificateManager {
	readonly status: CertificateStatus;
	start(): Promise<void>;
	stop(): void;
	retry(): void;
	challengeResponse(token: string): string | null;
}

export interface WebCertificatesOptions {
	hostnames: string[];
	domains: () => Promise<string[]>;
	store: {
		webStore(hostname: string): CertificateStore;
		webHostnames(): Promise<string[]>;
		removeWeb(hostname: string): Promise<void>;
	};
	directoryUrl: string;
	changed: () => void;
	email?: () => string | undefined;
	ca?: string;
	resolves?: (hostname: string) => Promise<boolean>;
	manager?: (hostname: string, changed: () => void) => WebCertificateManager;
	reconcileMs?: number;
	gapMs?: number;
	log?: (message: string) => void;
}

async function publishedAddress(hostname: string): Promise<boolean> {
	const answers = await Promise.allSettled([resolve4(hostname), resolve6(hostname)]);
	return answers.some((answer) => answer.status === "fulfilled" && answer.value.length > 0);
}

export class WebCertificates {
	readonly #options: WebCertificatesOptions;
	readonly #fixed: string[];
	readonly #managers = new Map<string, WebCertificateManager>();
	readonly #waiting = new Set<string>();
	#timer: ReturnType<typeof setInterval> | undefined;
	#running: Promise<void> | null = null;
	#stopped = false;

	constructor(options: WebCertificatesOptions) {
		this.#options = options;
		this.#fixed = [...new Set(options.hostnames.map((hostname) => hostname.toLowerCase()))];
	}

	async start(): Promise<void> {
		await this.reconcile();
		this.#timer = setInterval(() => void this.reconcile(), this.#options.reconcileMs ?? 2 * 60_000);
		this.#timer.unref();
	}

	reconcile(): Promise<void> {
		this.#running ??= this.#reconcile()
			.catch((error: unknown) =>
				this.#options.log?.(`RabbitMail could not review its web certificates: ${error instanceof Error ? error.message : String(error)}`),
			)
			.finally(() => {
				this.#running = null;
			});
		return this.#running;
	}

	async #reconcile(): Promise<void> {
		if (this.#stopped) {
			return;
		}

		const wanted = new Set(this.#fixed);

		for (const domain of await this.#options.domains()) {
			for (const prefix of WEB_NAME_PREFIXES) {
				wanted.add(`${prefix}.${domain.toLowerCase()}`);
			}
		}

		const stored = new Set(await this.#options.store.webHostnames());
		let removed = false;

		for (const [hostname, manager] of this.#managers) {
			if (!wanted.has(hostname)) {
				manager.stop();
				this.#managers.delete(hostname);
			}
		}

		for (const hostname of stored) {
			if (!wanted.has(hostname)) {
				await this.#options.store.removeWeb(hostname);
				removed = true;
			}
		}

		for (const hostname of this.#waiting) {
			if (!wanted.has(hostname)) {
				this.#waiting.delete(hostname);
			}
		}

		const resolves = this.#options.resolves ?? publishedAddress;

		for (const hostname of wanted) {
			if (this.#stopped) {
				return;
			}

			if (this.#managers.has(hostname)) {
				continue;
			}

			if (!this.#fixed.includes(hostname) && !stored.has(hostname) && !(await resolves(hostname).catch(() => false))) {
				this.#waiting.add(hostname);
				continue;
			}

			this.#waiting.delete(hostname);
			const manager = this.#manager(hostname);
			this.#managers.set(hostname, manager);
			await manager.start();

			if (!stored.has(hostname) && this.#options.gapMs !== 0) {
				await Bun.sleep(this.#options.gapMs ?? 500);
			}
		}

		if (removed) {
			this.#options.changed();
		}
	}

	#manager(hostname: string): WebCertificateManager {
		const changed = (): void => {
			if (!this.#stopped) {
				this.#options.changed();
			}
		};

		if (this.#options.manager) {
			return this.#options.manager(hostname, changed);
		}

		const email = this.#options.email?.();

		return new CertificateManager({
			hostname,
			directoryUrl: this.#options.directoryUrl,
			store: this.#options.store.webStore(hostname),
			...(email && { email }),
			...(this.#options.ca && { ca: this.#options.ca }),
			...(this.#options.log && { log: this.#options.log }),
			onCertificate: changed,
		});
	}

	challengeResponse(token: string): string | null {
		for (const manager of this.#managers.values()) {
			const answer = manager.challengeResponse(token);

			if (answer) {
				return answer;
			}
		}

		return null;
	}

	status(): WebCertificateView[] {
		const views: WebCertificateView[] = [];

		for (const [hostname, manager] of this.#managers) {
			const { state, notAfter, error, nextAttemptAt } = manager.status;
			views.push({ hostname, state, notAfter, error, nextAttemptAt });
		}

		for (const hostname of this.#waiting) {
			views.push({ hostname, state: "waiting", notAfter: null, error: `${hostname} has no DNS record yet`, nextAttemptAt: null });
		}

		const order = (hostname: string): number => (this.#fixed.includes(hostname) ? this.#fixed.indexOf(hostname) : this.#fixed.length);
		return views.sort((left, right) => order(left.hostname) - order(right.hostname) || left.hostname.localeCompare(right.hostname));
	}

	async retry(): Promise<void> {
		for (const manager of this.#managers.values()) {
			if (manager.status.state === "failed") {
				manager.retry();
			}
		}

		await this.reconcile();
	}

	stop(): void {
		this.#stopped = true;

		if (this.#timer) {
			clearInterval(this.#timer);
		}

		for (const manager of this.#managers.values()) {
			manager.stop();
		}
	}
}
