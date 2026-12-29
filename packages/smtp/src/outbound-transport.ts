import { resolveMx } from "node:dns/promises";
import { createTransport } from "nodemailer";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import type { TLSSocket } from "node:tls";
import { daneMatches, peerChain, type DaneLookup, type DaneState, type TlsaRecord } from "./dane.ts";
import { resolveAllowedMailHost, type ResolvedMailHost } from "./mail-host.ts";
import { mxMatchesPolicy, MtaStsResolver, type MtaStsPolicy } from "./mta-sts.ts";

export interface OutboundRecipientResult {
	recipient: string;
	status: "delivered" | "retry" | "failed";
	detail: string;
}

export interface OutboundDeliveryOptions {
	requireTls?: boolean;
}

export interface OutboundTransport {
	deliver(envelopeFrom: string, domain: string, recipients: string[], raw: Uint8Array, options?: OutboundDeliveryOptions): Promise<OutboundRecipientResult[]>;
}

export interface MailExchange {
	host: string;
	port?: number;
}

export interface MailExchangeResolver {
	resolve(domain: string): Promise<MailExchange[]>;
}

export class PermanentRoutingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PermanentRoutingError";
	}
}

const MAX_EXCHANGES = 5;

export class DnsMailExchangeResolver implements MailExchangeResolver {
	async resolve(domain: string): Promise<MailExchange[]> {
		try {
			const records = await resolveMx(domain);

			if (records.length === 0) {
				return [{ host: domain }];
			}

			if (records.every((record) => record.exchange === "" || record.exchange === ".")) {
				throw new PermanentRoutingError(`${domain} does not accept mail`);
			}

			return records
				.filter((record) => record.exchange !== "" && record.exchange !== ".")
				.sort((left, right) => left.priority - right.priority)
				.slice(0, MAX_EXCHANGES)
				.map((record) => ({ host: record.exchange.replace(/\.$/u, "") }));
		} catch (error) {
			if (error instanceof PermanentRoutingError) {
				throw error;
			}

			const code = (error as { code?: string }).code;

			if (code === "ENODATA") {
				return [{ host: domain }];
			}

			if (code === "ENOTFOUND") {
				throw new PermanentRoutingError(`${domain} does not exist`);
			}

			throw error;
		}
	}
}

interface SmtpFailure {
	message?: string;
	code?: string;
	responseCode?: number;
	response?: string;
	recipient?: string;
	rejected?: unknown[];
	rejectedErrors?: SmtpFailure[];
}

export interface SmtpOutboundTransportOptions {
	heloName: string;
	port?: number;
	allowPrivateHosts?: boolean;
	resolver?: MailExchangeResolver;
	connectionTimeoutMs?: number;
	socketTimeoutMs?: number;
	mtaSts?: MtaStsResolver | false;
	trustedCertificates?: string[];
	resolveHost?: (host: string) => Promise<ResolvedMailHost>;
	dane?: DaneLookup;
}

interface ExchangeRoute extends MailExchange {
	dane: DaneState;
}

function detail(failure: SmtpFailure, fallback: string): string {
	return (failure.response ?? failure.message ?? fallback)
		.replace(/[^\x20-\x7e]+/gu, " ")
		.trim()
		.slice(0, 300);
}

function permanent(failure: SmtpFailure): boolean {
	return typeof failure.responseCode === "number" && failure.responseCode >= 500;
}

function addressOf(value: unknown): string {
	return (typeof value === "string" ? value : ((value as { address?: string } | null)?.address ?? "")).toLowerCase();
}

function recipientResults(recipients: string[], accepted: string[], failures: SmtpFailure[], acceptedDetail: string): OutboundRecipientResult[] {
	return recipients.map((recipient) => {
		if (accepted.includes(recipient.toLowerCase())) {
			return { recipient, status: "delivered" as const, detail: acceptedDetail };
		}

		const failure = failures.find((entry) => entry.recipient?.toLowerCase() === recipient.toLowerCase()) ?? {};
		return {
			recipient,
			status: permanent(failure) ? ("failed" as const) : ("retry" as const),
			detail: detail(failure, "Recipient was not accepted"),
		};
	});
}

export class SmtpOutboundTransport implements OutboundTransport {
	readonly #options: SmtpOutboundTransportOptions;
	readonly #resolver: MailExchangeResolver;
	readonly #mtaSts: MtaStsResolver | null;

	constructor(options: SmtpOutboundTransportOptions) {
		this.#options = options;
		this.#resolver = options.resolver ?? new DnsMailExchangeResolver();
		this.#mtaSts = options.mtaSts === false ? null : (options.mtaSts ?? new MtaStsResolver({ allowPrivateHosts: options.allowPrivateHosts ?? false }));
	}

	async #policy(domain: string): Promise<MtaStsPolicy | null> {
		try {
			const policy = await this.#mtaSts?.policyFor(domain);
			return policy?.mode === "enforce" ? policy : null;
		} catch {
			return null;
		}
	}

	async deliver(
		envelopeFrom: string,
		domain: string,
		recipients: string[],
		raw: Uint8Array,
		options: OutboundDeliveryOptions = {},
	): Promise<OutboundRecipientResult[]> {
		const all = (status: "retry" | "failed", text: string): OutboundRecipientResult[] => recipients.map((recipient) => ({ recipient, status, detail: text }));
		let exchanges: MailExchange[];
		let secure = false;

		try {
			if (this.#options.dane) {
				const found = await this.#options.dane.exchanges(domain);

				if (found.exchanges === "nxdomain") {
					throw new PermanentRoutingError(`${domain} does not exist`);
				}

				if (found.exchanges === "null") {
					throw new PermanentRoutingError(`${domain} does not accept mail`);
				}

				secure = found.secure;
				exchanges = found.exchanges.map((host) => ({ host }));
			} else {
				exchanges = await this.#resolver.resolve(domain);
			}
		} catch (error) {
			return error instanceof PermanentRoutingError ? all("failed", error.message) : all("retry", `Mail servers for ${domain} could not be resolved`);
		}

		const policy = await this.#policy(domain);

		if (policy) {
			exchanges = exchanges.filter((exchange) => mxMatchesPolicy(exchange.host, policy.mx));

			if (exchanges.length === 0) {
				return all("retry", `No mail server of ${domain} matches its MTA-STS policy`);
			}
		}

		const encrypted = policy !== null || options.requireTls === true;
		let lastError = `No mail server for ${domain} could be reached`;
		let blocked = 0;
		let withoutTls = 0;

		for (const candidate of exchanges) {
			const exchange: ExchangeRoute = { ...candidate, dane: secure && this.#options.dane ? await this.#options.dane.state(candidate.host) : { kind: "none" } };

			if (exchange.dane.kind === "unavailable") {
				lastError = `${exchange.host}: ${exchange.dane.reason}`;
				continue;
			}

			let host;

			try {
				host = await (this.#options.resolveHost?.(exchange.host) ?? resolveAllowedMailHost(exchange.host, this.#options.allowPrivateHosts ?? false));
			} catch (error) {
				const message = error instanceof Error ? error.message : "";

				if (/private/iu.test(message)) {
					blocked += 1;
					lastError = `${exchange.host} is not a public mail server`;
				} else {
					lastError = `${exchange.host} could not be resolved`;
				}

				continue;
			}

			if (exchange.dane.kind === "required" || exchange.dane.kind === "tls-only") {
				try {
					return await this.#sendDane(host.address, exchange, envelopeFrom, recipients, raw);
				} catch (error) {
					const failure = error as SmtpFailure;

					if (permanent(failure)) {
						return all("failed", detail(failure, "Message was refused"));
					}

					lastError = `${exchange.host}: DANE requires ${exchange.dane.kind === "required" ? "a certificate that matches its TLSA record" : "TLS"}, ${detail(failure, "connection failed")}`;
				}

				continue;
			}

			for (const useTls of encrypted ? [true] : [true, false]) {
				try {
					return await this.#send(
						host.address,
						host.servername,
						exchange.port,
						useTls,
						policy ? exchange.host : undefined,
						encrypted,
						envelopeFrom,
						recipients,
						raw,
					);
				} catch (error) {
					const failure = error as SmtpFailure;

					if (!policy && encrypted && failure.code === "ETLS") {
						withoutTls += permanent(failure) ? 1 : 0;
						lastError = `${exchange.host}: TLS is required for outgoing mail, ${detail(failure, "the connection could not be encrypted")}`;
						break;
					}

					if (permanent(failure)) {
						return all("failed", detail(failure, "Message was refused"));
					}

					lastError = `${exchange.host}: ${policy ? "MTA-STS requires a valid TLS certificate, " : ""}${detail(failure, "connection failed")}`;

					if (!(useTls && failure.code === "ETLS")) {
						break;
					}
				}
			}
		}

		if (withoutTls > 0 && withoutTls === exchanges.length) {
			return all("failed", `${domain} does not accept encrypted connections, and this server sends mail only over TLS`);
		}

		return blocked === exchanges.length ? all("failed", lastError) : all("retry", lastError);
	}

	#sendDane(address: string, exchange: ExchangeRoute, envelopeFrom: string, recipients: string[], raw: Uint8Array): Promise<OutboundRecipientResult[]> {
		const records: TlsaRecord[] = exchange.dane.kind === "required" ? exchange.dane.records : [];
		const connection = new SMTPConnection({
			host: address,
			port: exchange.port ?? this.#options.port ?? 25,
			name: this.#options.heloName,
			secure: false,
			requireTLS: true,
			opportunisticTLS: true,
			connectionTimeout: this.#options.connectionTimeoutMs ?? 30_000,
			greetingTimeout: this.#options.connectionTimeoutMs ?? 30_000,
			socketTimeout: this.#options.socketTimeoutMs ?? 120_000,
			logger: false,
			debug: false,
			tls: { rejectUnauthorized: false, servername: exchange.host },
		});

		return new Promise<OutboundRecipientResult[]>((resolve, reject) => {
			let settled = false;
			const finish = (error: unknown, results?: OutboundRecipientResult[]) => {
				if (settled) {
					return;
				}

				settled = true;
				connection.close();

				if (error) {
					reject(error);
				} else {
					resolve(results!);
				}
			};
			connection.once("error", (error: unknown) => finish(error));
			connection.connect((error?: Error | null) => {
				if (error) {
					finish(error);
					return;
				}

				const socket = (connection as unknown as { _socket?: TLSSocket })._socket;

				if (!connection.secure || !socket || typeof socket.getPeerCertificate !== "function") {
					finish(Object.assign(new Error("the server did not start TLS"), { code: "EDANE" }));
					return;
				}

				if (records.length > 0 && !daneMatches(peerChain(socket.getPeerCertificate(true)), records, [exchange.host])) {
					finish(Object.assign(new Error("the certificate does not match the TLSA record"), { code: "EDANE" }));
					return;
				}

				connection.send({ from: envelopeFrom, to: recipients }, Buffer.from(raw), (sendError, info) => {
					const failure = sendError as SmtpFailure | null;

					if (failure && !(failure.code === "EENVELOPE" && failure.rejectedErrors?.length)) {
						finish(failure);
						return;
					}

					const accepted = failure ? [] : (info?.accepted ?? []).map(addressOf);
					const failures = failure
						? (failure.rejectedErrors ?? [])
						: (((info as { rejectedErrors?: SmtpFailure[] } | undefined)?.rejectedErrors ?? []) as SmtpFailure[]);
					finish(
						null,
						recipientResults(
							recipients,
							accepted,
							failures,
							records.length > 0 ? "Accepted over TLS verified with DANE" : "Accepted over TLS required by DANE",
						),
					);
				});
			});
		});
	}

	async #send(
		address: string,
		servername: string | undefined,
		port: number | undefined,
		useTls: boolean,
		verifiedName: string | undefined,
		encrypted: boolean,
		envelopeFrom: string,
		recipients: string[],
		raw: Uint8Array,
	): Promise<OutboundRecipientResult[]> {
		const transport = createTransport({
			host: address,
			port: port ?? this.#options.port ?? 25,
			name: this.#options.heloName,
			secure: false,
			opportunisticTLS: useTls,
			ignoreTLS: !useTls,
			requireTLS: verifiedName !== undefined || encrypted,
			connectionTimeout: this.#options.connectionTimeoutMs ?? 30_000,
			greetingTimeout: this.#options.connectionTimeoutMs ?? 30_000,
			socketTimeout: this.#options.socketTimeoutMs ?? 120_000,
			maxResponseSize: 1024 * 1024,
			disableFileAccess: true,
			disableUrlAccess: true,
			logger: false,
			debug: false,
			tls: verifiedName
				? {
						rejectUnauthorized: true,
						servername: verifiedName,
						...(this.#options.trustedCertificates && { ca: this.#options.trustedCertificates }),
					}
				: {
						rejectUnauthorized: false,
						...(servername && { servername }),
					},
		});

		try {
			let failures: SmtpFailure[] = [];
			let accepted: string[];

			try {
				const result = await transport.sendMail({
					envelope: { from: envelopeFrom, to: recipients },
					raw: Buffer.from(raw),
					disableFileAccess: true,
					disableUrlAccess: true,
				});
				accepted = result.accepted.map(addressOf);
				failures = (result as { rejectedErrors?: SmtpFailure[] }).rejectedErrors ?? [];
			} catch (error) {
				const failure = error as SmtpFailure;

				if (failure.code !== "EENVELOPE" || !failure.rejectedErrors?.length) {
					throw error;
				}

				accepted = [];
				failures = failure.rejectedErrors;
			}

			return recipientResults(recipients, accepted, failures, "Accepted");
		} finally {
			transport.close();
		}
	}
}

export type SmtpRelaySecurity = "tls" | "starttls";

type Mailer = ReturnType<typeof createTransport>;

export interface SmtpRelayOptions {
	host: string;
	port: number;
	security: SmtpRelaySecurity;
	username: string;
	password: string;
	heloName: string;
	allowPrivateHosts?: boolean;
	connectionTimeoutMs?: number;
	socketTimeoutMs?: number;
	trustedCertificates?: string[];
	resolveHost?: (host: string) => Promise<ResolvedMailHost>;
}

export class SmtpRelayError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SmtpRelayError";
	}
}

function relayRefusedMessage(failure: SmtpFailure): boolean {
	return permanent(failure) && (failure.code === "EENVELOPE" || failure.code === "EMESSAGE");
}

export class SmtpRelayTransport implements OutboundTransport {
	readonly #options: SmtpRelayOptions;

	constructor(options: SmtpRelayOptions) {
		this.#options = options;
	}

	get host(): string {
		return this.#options.host;
	}

	#explain(failure: SmtpFailure): string {
		const text = detail(failure, "connection failed");
		return failure.code === "EAUTH" ? `${this.#options.host} refused the user name or password: ${text}` : `${this.#options.host}: ${text}`;
	}

	async #transport(): Promise<Mailer> {
		let host: ResolvedMailHost;

		try {
			host = await (this.#options.resolveHost?.(this.#options.host) ?? resolveAllowedMailHost(this.#options.host, this.#options.allowPrivateHosts ?? false));
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			throw new SmtpRelayError(/private/iu.test(message) ? `${this.#options.host} is not a public mail server` : `${this.#options.host} could not be resolved`);
		}

		return createTransport({
			host: host.address,
			port: this.#options.port,
			name: this.#options.heloName,
			secure: this.#options.security === "tls",
			requireTLS: this.#options.security === "starttls",
			...(this.#options.username && { auth: { user: this.#options.username, pass: this.#options.password } }),
			connectionTimeout: this.#options.connectionTimeoutMs ?? 30_000,
			greetingTimeout: this.#options.connectionTimeoutMs ?? 30_000,
			socketTimeout: this.#options.socketTimeoutMs ?? 120_000,
			maxResponseSize: 1024 * 1024,
			disableFileAccess: true,
			disableUrlAccess: true,
			logger: false,
			debug: false,
			tls: {
				rejectUnauthorized: true,
				minVersion: "TLSv1.2",
				...(host.servername && { servername: host.servername }),
				...(this.#options.trustedCertificates && { ca: this.#options.trustedCertificates }),
			},
		});
	}

	async verify(): Promise<string> {
		const transport = await this.#transport();

		try {
			await transport.verify();
			return this.#options.username ? `Signed in to ${this.#options.host} over TLS` : `Connected to ${this.#options.host} over TLS`;
		} catch (error) {
			throw new SmtpRelayError(this.#explain(error as SmtpFailure));
		} finally {
			transport.close();
		}
	}

	async deliver(envelopeFrom: string, _domain: string, recipients: string[], raw: Uint8Array): Promise<OutboundRecipientResult[]> {
		const all = (status: "retry" | "failed", text: string): OutboundRecipientResult[] => recipients.map((recipient) => ({ recipient, status, detail: text }));
		let transport: Mailer;

		try {
			transport = await this.#transport();
		} catch (error) {
			return all("retry", error instanceof Error ? error.message : "The relay could not be reached");
		}

		try {
			const result = await transport.sendMail({
				envelope: { from: envelopeFrom, to: recipients },
				raw: Buffer.from(raw),
				disableFileAccess: true,
				disableUrlAccess: true,
			});
			return recipientResults(
				recipients,
				result.accepted.map(addressOf),
				(result as { rejectedErrors?: SmtpFailure[] }).rejectedErrors ?? [],
				`Accepted by ${this.#options.host}`,
			);
		} catch (error) {
			const failure = error as SmtpFailure;

			if (failure.code === "EENVELOPE" && failure.rejectedErrors?.length) {
				return recipientResults(recipients, [], failure.rejectedErrors, `Accepted by ${this.#options.host}`);
			}

			return all(relayRefusedMessage(failure) ? "failed" : "retry", this.#explain(failure));
		} finally {
			transport.close();
		}
	}
}
