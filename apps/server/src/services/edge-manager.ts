import { EdgeLinkClient, EdgeOfflineError, type EdgeEvent, type EdgeHolding, type EdgeStatus, type MailAppService } from "@rabbitmail/edge-link";
import type { InboundHandler, OutboundDeliveryOptions, OutboundRecipientResult, OutboundTransport } from "@rabbitmail/smtp";
import { EMPTY_EDGE_TRAFFIC, type EdgeHoldingKeys, type EdgeRepository, type EdgeServer, type EdgeTraffic } from "../database/edge-repository.ts";
import type { LocalInbound } from "../mail/local-inbound.ts";

export interface EdgeManagerOptions {
	serverName: string;
	maxMessageBytes: () => number;
	maxRecipients: number;
	flushIntervalMs?: number;
	addresses?: () => Promise<string[]>;
	directoryRefreshMs?: number;
	tls?: { ca?: string };
}

const OFFLINE: EdgeStatus = {
	state: "offline",
	hostname: null,
	version: null,
	smtpTlsa: null,
	daneManaged: false,
	danePhase: "idle",
	sendsMail: false,
	relaysMailApps: false,
	mailAppConnections: 0,
	connectedAt: null,
	lastSeenAt: null,
	latencyMs: null,
	error: null,
};

function today(): string {
	return new Date().toISOString().slice(0, 10);
}

const NO_EDGE_ONLINE = "No edge server is online to send through";
const EDGE_TOO_OLD_FOR_TLS = "The edge servers have to be updated before they can send mail only over TLS";

export class EdgeManager implements OutboundTransport {
	readonly #edges: EdgeRepository;
	readonly #inbound: LocalInbound;
	readonly #options: EdgeManagerOptions;
	readonly #clients = new Map<string, EdgeLinkClient>();
	readonly #hostnames = new Map<string, string>();
	#pending = new Map<string, EdgeTraffic>();
	readonly #lastConnection = new Map<string, string>();
	#flushing: Promise<void> = Promise.resolve();
	#timer: Timer | null = null;
	#sendThroughEdges = false;
	#holdMail = false;
	#holdingKeys: EdgeHoldingKeys | null = null;
	#mailAppPorts: Partial<Record<MailAppService, number>> | null = null;
	#directoryTimer: Timer | null = null;

	constructor(edges: EdgeRepository, inbound: LocalInbound, options: EdgeManagerOptions) {
		this.#edges = edges;
		this.#inbound = inbound;
		this.#options = options;
	}

	get sendThroughEdges(): boolean {
		return this.#sendThroughEdges;
	}

	get holdMail(): boolean {
		return this.#holdMail;
	}

	async updateSettings(settings: { sendThroughEdges: boolean; holdMail: boolean }): Promise<void> {
		await this.#edges.updateSettings(settings);
		this.#sendThroughEdges = settings.sendThroughEdges;
		this.#holdMail = settings.holdMail;
		this.#refreshHolding();
	}

	setMailAppPorts(ports: Partial<Record<MailAppService, number>> | null): void {
		this.#mailAppPorts = ports;

		for (const client of this.#clients.values()) {
			client.refreshRelay();
		}
	}

	async publishChallenge(token: string, answer: string | null): Promise<void> {
		await Promise.all([...this.#clients.values()].map((client) => client.setChallenge(token, answer)));
	}

	#holding(): EdgeHolding | null {
		const keys = this.#holdingKeys;
		const addresses = this.#options.addresses;

		if (!keys) {
			return null;
		}

		return {
			publicKey: this.#holdMail ? keys.publicKey : null,
			privateKey: keys.privateKey,
			addresses: addresses ?? (async () => []),
		};
	}

	#refreshHolding(): void {
		for (const client of this.#clients.values()) {
			void client.refreshHolding().catch((error: unknown) => {
				console.error("Edge address list could not be sent", error);
			});
		}
	}

	async start(): Promise<void> {
		const settings = await this.#edges.settings();
		this.#sendThroughEdges = settings.sendThroughEdges;
		this.#holdMail = settings.holdMail;
		this.#holdingKeys = await this.#edges.holdingKeys();
		this.#directoryTimer = setInterval(() => this.#refreshHolding(), this.#options.directoryRefreshMs ?? 5 * 60_000);
		this.#directoryTimer.unref();

		for (const edge of await this.#edges.list()) {
			const code = await this.#edges.pairingCode(edge.id);

			if (code) {
				this.connect(edge, code);
			}
		}

		this.#timer = setInterval(() => void this.flush(), this.#options.flushIntervalMs ?? 15_000);
		this.#timer.unref();
	}

	async stop(): Promise<void> {
		if (this.#timer) {
			clearInterval(this.#timer);
		}

		if (this.#directoryTimer) {
			clearInterval(this.#directoryTimer);
		}

		for (const client of this.#clients.values()) {
			client.stop();
		}

		this.#clients.clear();
		await this.flush();
	}

	connect(edge: EdgeServer, pairingCode: string): void {
		this.#clients.get(edge.id)?.stop();
		this.#hostnames.set(edge.id, edge.hostname);
		const inbound: InboundHandler = this.#inbound.withSource(`edge:${edge.hostname}`);
		const client = new EdgeLinkClient({
			url: edge.address,
			pairingCode,
			serverName: this.#options.serverName,
			maxMessageBytes: this.#options.maxMessageBytes,
			maxRecipients: this.#options.maxRecipients,
			inbound,
			onEvent: (event) => this.#record(edge.id, event),
			holding: () => this.#holding(),
			mailAppPorts: () => this.#mailAppPorts,
			onStatus: (status) => {
				if (status.hostname && status.hostname !== this.#hostnames.get(edge.id)) {
					this.#hostnames.set(edge.id, status.hostname);
					void this.#edges.updateHostname(edge.id, status.hostname).catch(() => undefined);
				}
			},
			...(this.#options.tls && { tls: this.#options.tls }),
		});
		this.#clients.set(edge.id, client);
		client.start();
	}

	disconnect(id: string): void {
		this.#clients.get(id)?.stop();
		this.#clients.delete(id);
		this.#hostnames.delete(id);
		this.#pending.delete(id);
		this.#lastConnection.delete(id);
	}

	status(id: string): EdgeStatus {
		return this.#clients.get(id)?.status ?? OFFLINE;
	}

	lastConnectionAt(id: string): string | null {
		return this.#lastConnection.get(id) ?? null;
	}

	sendingEdges(): number {
		return [...this.#clients.values()].filter((client) => client.status.state === "online" && client.status.sendsMail).length;
	}

	async deliver(
		envelopeFrom: string,
		domain: string,
		recipients: string[],
		raw: Uint8Array,
		options: OutboundDeliveryOptions = {},
	): Promise<OutboundRecipientResult[]> {
		const online = [...this.#clients.entries()].filter(([, client]) => client.status.state === "online" && client.status.sendsMail);
		const candidates = online
			.filter(([, client]) => !options.requireTls || client.canRequireTls)
			.sort(
				([, left], [, right]) =>
					left.sendsInFlight - right.sendsInFlight || (left.status.latencyMs ?? Number.MAX_SAFE_INTEGER) - (right.status.latencyMs ?? Number.MAX_SAFE_INTEGER),
			);

		for (const [edgeId, client] of candidates) {
			let results: OutboundRecipientResult[];

			try {
				results = await client.send(envelopeFrom, domain, recipients, raw, options);
			} catch (error) {
				if (error instanceof EdgeOfflineError) {
					continue;
				}

				throw error;
			}

			this.#recordSend(edgeId, results);
			return results.map((result) => ({
				...result,
				detail: `${result.detail} (through ${client.status.hostname ?? "an edge server"})`.slice(0, 300),
			}));
		}

		const detail = online.length > candidates.length && candidates.length === 0 ? EDGE_TOO_OLD_FOR_TLS : NO_EDGE_ONLINE;
		return recipients.map((recipient) => ({ recipient, status: "retry", detail }));
	}

	#recordSend(edgeId: string, results: OutboundRecipientResult[]): void {
		const delta = { ...(this.#pending.get(edgeId) ?? EMPTY_EDGE_TRAFFIC) };

		for (const result of results) {
			if (result.status === "delivered") {
				delta.sent += 1;
			} else if (result.status === "retry") {
				delta.sendDeferred += 1;
			} else {
				delta.sendFailed += 1;
			}
		}

		this.#pending.set(edgeId, delta);
	}

	hostnames(): string[] {
		return [...new Set(this.#hostnames.values())].sort();
	}

	smtpTlsa(hostname: string): string | null {
		const matches = [...this.#clients.values()].map((client) => client.status).filter((status) => status.state === "online" && status.hostname === hostname);
		return matches.length === 1 ? matches[0]!.smtpTlsa : null;
	}

	daneManaged(hostname: string): boolean {
		return [...this.#clients.values()].some((client) => {
			const status = client.status;
			return status.state === "online" && status.hostname === hostname && status.daneManaged;
		});
	}

	danePhase(hostname: string): "idle" | "publishing" | "waiting" | "cleaning" | "error" {
		const status = [...this.#clients.values()].map((client) => client.status).find((item) => item.state === "online" && item.hostname === hostname);
		return status?.danePhase ?? "idle";
	}

	#record(edgeId: string, event: EdgeEvent): void {
		const delta = { ...(this.#pending.get(edgeId) ?? EMPTY_EDGE_TRAFFIC) };

		if (event.kind === "counters") {
			if (event.counters.connections > 0) {
				this.#lastConnection.set(edgeId, new Date().toISOString());
			}

			delta.connections += event.counters.connections;
			delta.deferred += event.counters.deferredOffline;
			delta.held += event.counters.held;
		} else if (event.kind === "recipient") {
			delta.recipientsRefused += event.accepted ? 0 : 1;
		} else if (event.code < 300) {
			delta.accepted += 1;
			delta.bytes += event.bytes;
		} else if (event.code < 500) {
			delta.deferred += 1;
		} else {
			delta.refused += 1;
		}

		this.#pending.set(edgeId, delta);
	}

	flush(): Promise<void> {
		this.#flushing = this.#flushing.then(async () => {
			const pending = this.#pending;
			this.#pending = new Map();
			const day = today();

			for (const [edgeId, delta] of pending) {
				try {
					await this.#edges.addTraffic(edgeId, day, delta);
				} catch (error) {
					console.error("Edge statistics could not be saved", error);
				}
			}
		});
		return this.#flushing;
	}
}
