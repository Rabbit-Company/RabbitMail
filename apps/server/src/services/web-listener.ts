import { markHttps } from "./client-address.ts";

type Server = ReturnType<typeof Bun.serve>;

export type WebFetch = (request: Request, server: Server) => Response | Promise<Response>;

export interface WebTlsCertificate {
	hostname: string;
	cert: string;
	key: string;
}

export interface WebListenerOptions {
	host: string;
	port: number;
	publicPort: number;
	redirectPort: number | null;
	http2: boolean;
	primary: string;
	fetch: WebFetch;
	certificates: {
		webMark(): Promise<string>;
		webCertificates(): Promise<WebTlsCertificate[]>;
	};
	pollMs?: number;
	log?: (message: string) => void;
}

export const CHALLENGE_PATH = "/.well-known/acme-challenge/";
const HSTS = "max-age=31536000";

export class WebListener {
	readonly #options: WebListenerOptions;
	#server: Server | undefined;
	#redirect: Server | undefined;
	#mark: string | null = null;
	#failedMark: string | null = null;
	#hostnames: string[] = [];
	#timer: ReturnType<typeof setInterval> | undefined;
	#running: Promise<void> | null = null;
	#again = false;
	#stopped = false;

	constructor(options: WebListenerOptions) {
		this.#options = options;
	}

	get port(): number | null {
		return this.#server?.port ?? null;
	}

	get redirectPort(): number | null {
		return this.#redirect?.port ?? null;
	}

	get hostnames(): string[] {
		return [...this.#hostnames];
	}

	async start(): Promise<void> {
		const { redirectPort, host } = this.#options;

		if (redirectPort !== null) {
			this.#redirect = Bun.serve({ hostname: host, port: redirectPort, fetch: (request, server) => this.#redirected(request, server) });
			this.#options.log?.(`RabbitMail answers certificate checks and redirects to HTTPS on http://${host}:${this.#redirect.port}`);
		}

		await this.refresh();

		if (!this.#server) {
			this.#options.log?.(`RabbitMail opens HTTPS on ${host}:${this.#options.port} as soon as it has a certificate for ${this.#options.primary}`);
		}

		this.#timer = setInterval(() => void this.refresh(), this.#options.pollMs ?? 30_000);
		this.#timer.unref();
	}

	refresh(): Promise<void> {
		if (this.#running) {
			this.#again = true;
			return this.#running;
		}

		const run = this.#load()
			.catch(() => undefined)
			.finally(() => {
				this.#running = null;

				if (this.#again && !this.#stopped) {
					this.#again = false;
					void this.refresh();
				}
			});
		this.#running = run;
		return run;
	}

	async #load(): Promise<void> {
		if (this.#stopped) {
			return;
		}

		const mark = await this.#options.certificates.webMark();

		if (mark === this.#mark || mark === this.#failedMark) {
			return;
		}

		const { primary } = this.#options;
		const certificates = (await this.#options.certificates.webCertificates()).sort(
			(left, right) => Number(right.hostname === primary) - Number(left.hostname === primary) || left.hostname.localeCompare(right.hostname),
		);

		if (this.#stopped) {
			return;
		}

		if (certificates.length === 0) {
			this.#mark = mark;
			return;
		}

		const previous = this.#server;

		try {
			this.#server = Bun.serve({
				hostname: this.#options.host,
				port: previous?.port ?? this.#options.port,
				reusePort: true,
				http2: this.#options.http2,
				tls: certificates.map((certificate) => ({ serverName: certificate.hostname, cert: certificate.cert, key: certificate.key })),
				fetch: (request, server) => this.#secure(request, server),
			});
		} catch (error) {
			this.#failedMark = mark;
			this.#options.log?.(`RabbitMail could not use the stored web certificates: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}

		this.#mark = mark;
		this.#failedMark = null;
		this.#hostnames = certificates.map((certificate) => certificate.hostname);

		if (previous) {
			void previous.stop();
		} else {
			this.#options.log?.(`RabbitMail Server listening on https://${this.#options.host}:${this.#server.port}`);
		}
	}

	async #secure(request: Request, server: Server): Promise<Response> {
		markHttps(request);
		const response = await this.#options.fetch(request, server);

		try {
			response.headers.set("Strict-Transport-Security", HSTS);
		} catch {}

		return response;
	}

	#redirected(request: Request, server: Server): Response | Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname.startsWith(CHALLENGE_PATH)) {
			return this.#options.fetch(request, server);
		}

		if (!url.hostname) {
			return new Response("Bad request\n", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
		}

		const port = this.#options.publicPort === 443 ? "" : `:${this.#options.publicPort}`;
		return new Response(null, { status: 308, headers: { Location: `https://${url.hostname}${port}${url.pathname}${url.search}` } });
	}

	async stop(): Promise<void> {
		this.#stopped = true;

		if (this.#timer) {
			clearInterval(this.#timer);
		}

		await Promise.all([this.#server?.stop(true), this.#redirect?.stop(true)]);
	}
}
