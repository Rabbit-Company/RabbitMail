import { isIP } from "node:net";
import {
	SmtpRelayTransport,
	type OutboundDeliveryOptions,
	type OutboundRecipientResult,
	type OutboundTransport,
	type ResolvedMailHost,
	type SmtpRelaySecurity,
} from "@rabbitmail/smtp";
import { DEFAULT_RELAY_SETTINGS, type RelayRepository, type RelaySettings } from "../database/relay-repository.ts";
import { isSrsAddress } from "../mail/srs.ts";

export interface RelayInput {
	enabled: boolean;
	host: string;
	port: number;
	security: SmtpRelaySecurity;
	username: string;
	password: string;
	relayForwarded: boolean;
}

export interface RelayView {
	enabled: boolean;
	host: string;
	port: number;
	security: SmtpRelaySecurity;
	username: string;
	hasPassword: boolean;
	relayForwarded: boolean;
}

export interface OutboundRelayOptions {
	heloName: string;
	allowPrivateHosts: boolean;
	connectionTimeoutMs?: number;
	socketTimeoutMs?: number;
	trustedCertificates?: string[];
	resolveHost?: (host: string) => Promise<ResolvedMailHost>;
	refreshMs?: number;
}

export class RelaySettingsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RelaySettingsError";
	}
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

function validHost(host: string): boolean {
	return isIP(host) !== 0 || HOSTNAME.test(host);
}

export function sentByMailbox(envelopeFrom: string): boolean {
	return envelopeFrom !== "" && !isSrsAddress(envelopeFrom);
}

export function parseRelayInput(value: Record<string, unknown>): RelayInput {
	const { enabled, host, port, security, username, password, relayForwarded } = value;

	if (
		typeof enabled !== "boolean" ||
		typeof host !== "string" ||
		typeof port !== "number" ||
		(security !== "tls" && security !== "starttls") ||
		typeof username !== "string" ||
		typeof password !== "string" ||
		typeof relayForwarded !== "boolean"
	) {
		throw new RelaySettingsError("Request body is invalid");
	}

	const normalizedHost = host.trim().toLowerCase().replace(/\.$/u, "");

	if (normalizedHost && !validHost(normalizedHost)) {
		throw new RelaySettingsError("Host must be a host name such as smtp.example.com or an IP address");
	}

	if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
		throw new RelaySettingsError("Port must be a number from 1 to 65535");
	}

	if (username.length > 320 || CONTROL.test(username)) {
		throw new RelaySettingsError("User name must be at most 320 characters on one line");
	}

	if (password.length > 1024 || CONTROL.test(password)) {
		throw new RelaySettingsError("Password must be at most 1024 characters on one line");
	}

	return { enabled, host: normalizedHost, port, security, username: username.trim(), password, relayForwarded };
}

function view(settings: RelaySettings): RelayView {
	return {
		enabled: settings.enabled,
		host: settings.host,
		port: settings.port,
		security: settings.security,
		username: settings.username,
		hasPassword: settings.password !== "",
		relayForwarded: settings.relayForwarded,
	};
}

interface ActiveRelay {
	settings: RelaySettings;
	transport: SmtpRelayTransport | null;
	expiresAt: number;
}

export class OutboundRelay implements OutboundTransport {
	readonly #repository: RelayRepository;
	readonly #fallback: OutboundTransport;
	readonly #options: OutboundRelayOptions;
	#active: ActiveRelay = { settings: { ...DEFAULT_RELAY_SETTINGS }, transport: null, expiresAt: 0 };

	constructor(repository: RelayRepository, fallback: OutboundTransport, options: OutboundRelayOptions) {
		this.#repository = repository;
		this.#fallback = fallback;
		this.#options = options;
	}

	#transport(settings: RelaySettings): SmtpRelayTransport {
		return new SmtpRelayTransport({
			host: settings.host,
			port: settings.port,
			security: settings.security,
			username: settings.username,
			password: settings.password,
			heloName: this.#options.heloName,
			allowPrivateHosts: this.#options.allowPrivateHosts,
			...(this.#options.connectionTimeoutMs !== undefined && { connectionTimeoutMs: this.#options.connectionTimeoutMs }),
			...(this.#options.socketTimeoutMs !== undefined && { socketTimeoutMs: this.#options.socketTimeoutMs }),
			...(this.#options.trustedCertificates && { trustedCertificates: this.#options.trustedCertificates }),
			...(this.#options.resolveHost && { resolveHost: this.#options.resolveHost }),
		});
	}

	#use(settings: RelaySettings): ActiveRelay {
		this.#active = {
			settings,
			transport: settings.enabled && settings.host ? this.#transport(settings) : null,
			expiresAt: Date.now() + (this.#options.refreshMs ?? 10_000),
		};
		return this.#active;
	}

	async #current(): Promise<ActiveRelay> {
		if (this.#active.expiresAt > Date.now()) {
			return this.#active;
		}

		try {
			return this.#use(await this.#repository.settings());
		} catch (error) {
			console.error("Outgoing relay settings could not be read", error);
			this.#active.expiresAt = Date.now() + (this.#options.refreshMs ?? 10_000);
			return this.#active;
		}
	}

	async start(): Promise<void> {
		this.#use(await this.#repository.settings());
	}

	get active(): boolean {
		return this.#active.transport !== null;
	}

	async view(): Promise<RelayView> {
		return view((await this.#current()).settings);
	}

	async #resolve(input: RelayInput): Promise<RelaySettings> {
		const saved = (await this.#current()).settings;
		const sameAccount = saved.host === input.host && saved.username === input.username;
		const password = input.username ? input.password || (sameAccount ? saved.password : "") : "";

		if (input.enabled && !input.host) {
			throw new RelaySettingsError("Enter the host name of the relay");
		}

		if (input.username && !password) {
			throw new RelaySettingsError(
				sameAccount ? "Enter the password or API key for the relay" : "Enter the password or API key again, because the host or user name changed",
			);
		}

		return { ...input, password };
	}

	async update(input: RelayInput, now = new Date()): Promise<RelayView> {
		const settings = await this.#resolve(input);
		await this.#repository.update(settings, now);
		return view(this.#use(settings).settings);
	}

	async test(input: RelayInput): Promise<string> {
		const settings = await this.#resolve({ ...input, enabled: true });
		return await this.#transport(settings).verify();
	}

	async deliver(
		envelopeFrom: string,
		domain: string,
		recipients: string[],
		raw: Uint8Array,
		options?: OutboundDeliveryOptions,
	): Promise<OutboundRecipientResult[]> {
		const relay = await this.#current();

		if (relay.transport && (relay.settings.relayForwarded || sentByMailbox(envelopeFrom))) {
			return await relay.transport.deliver(envelopeFrom, domain, recipients, raw);
		}

		return await this.#fallback.deliver(envelopeFrom, domain, recipients, raw, options);
	}
}
