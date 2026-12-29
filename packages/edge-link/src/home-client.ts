import { createConnection, isIPv6 } from "node:net";
import type { InboundEnvelope, InboundHandler, OutboundRecipientResult, SmtpReply } from "@rabbitmail/smtp";
import { openSealedMessage } from "@rabbitmail/vault";
import { heldMessageContext, unpackHeldMessage } from "./edge-queue.ts";
import {
	CHUNK_BYTES,
	DIRECTORY_PART_SIZE,
	MAX_DIRECTORY_PARTS,
	addressDigest,
	EDGE_FEATURE_REQUIRE_TLS,
	EDGE_FEATURES_HEADER,
	EDGE_PAIR_PATH,
	EDGE_PROTOCOL_VERSION,
	chunkFrame,
	edgeLinkUrl,
	parseEnvelope,
	parseEdgeFrame,
	readChunkFrame,
	sanitizeReplyText,
	transferId,
	type EdgeCounters,
	type HomeFrame,
	type MailAppService,
} from "./protocol.ts";
import { RelayStreams } from "./relay.ts";

export interface EdgeStatus {
	state: "connecting" | "online" | "offline";
	hostname: string | null;
	version: string | null;
	smtpTlsa: string | null;
	daneManaged: boolean;
	danePhase: "idle" | "publishing" | "waiting" | "cleaning" | "error";
	sendsMail: boolean;
	relaysMailApps: boolean;
	mailAppConnections: number;
	connectedAt: string | null;
	lastSeenAt: string | null;
	latencyMs: number | null;
	error: string | null;
}

export type EdgeEvent =
	{ kind: "message"; code: number; bytes: number; held: boolean } | { kind: "recipient"; accepted: boolean } | { kind: "counters"; counters: EdgeCounters };

export interface EdgeLinkClientOptions {
	url: string;
	pairingCode: string;
	serverName: string;
	maxMessageBytes: () => number;
	maxRecipients: number;
	inbound: InboundHandler;
	onEvent?: (event: EdgeEvent) => void;
	onStatus?: (status: EdgeStatus) => void;
	pingIntervalMs?: number;
	maxTransfers?: number;
	retryDelaysMs?: number[];
	sendTimeoutMs?: number;
	holding?: () => EdgeHolding | null;
	mailAppPorts?: () => Partial<Record<MailAppService, number>> | null;
	maxMailAppConnections?: number;
	tls?: { ca?: string };
}

export interface EdgeHolding {
	publicKey: Uint8Array | null;
	privateKey: Uint8Array;
	addresses(): Promise<string[]>;
}

export class EdgeOfflineError extends Error {}

interface PendingSend {
	recipients: string[];
	resolve(results: OutboundRecipientResult[]): void;
	timer: Timer;
}

interface Transfer {
	envelope: InboundEnvelope | null;
	size: number;
	received: number;
	chunks: Uint8Array[];
}

type BunWebSocketConstructor = new (url: string, options: { headers: Record<string, string>; tls?: { ca?: string } }) => WebSocket;

const LinkSocket = WebSocket as unknown as BunWebSocketConstructor;

const DEFAULT_RETRY_DELAYS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];

export class EdgeLinkClient {
	readonly #options: EdgeLinkClientOptions;
	readonly #url: URL;
	readonly #transfers = new Map<string, Transfer>();
	readonly #sends = new Map<string, PendingSend>();
	readonly #challenges = new Map<string, () => void>();
	readonly #streams = new RelayStreams({
		data: (id, chunk) => {
			if (this.#socket?.readyState !== WebSocket.OPEN) {
				return false;
			}

			this.#socket.send(chunkFrame(id, chunk));
			return true;
		},
		credit: (id, bytes) => this.#send({ t: "stream-credit", id, bytes }),
		close: (id) => this.#send({ t: "stream-close", id }),
	});
	#socket: WebSocket | null = null;
	#stopped = true;
	#attempt = 0;
	#retryTimer: Timer | null = null;
	#pingTimer: Timer | null = null;
	#lastPong = 0;
	#directoryVersion: string | null = null;
	#queueKey: string | null | undefined = undefined;
	readonly #salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
	#canRequireTls = false;
	#status: EdgeStatus = {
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

	constructor(options: EdgeLinkClientOptions) {
		this.#options = options;
		this.#url = edgeLinkUrl(options.url);
	}

	get status(): EdgeStatus {
		return { ...this.#status, mailAppConnections: this.#streams.size };
	}

	get sendsInFlight(): number {
		return this.#sends.size;
	}

	get canRequireTls(): boolean {
		return this.#canRequireTls;
	}

	async send(from: string, domain: string, recipients: string[], raw: Uint8Array, options: { requireTls?: boolean } = {}): Promise<OutboundRecipientResult[]> {
		const socket = this.#socket;

		if (!socket || socket.readyState !== WebSocket.OPEN || this.#status.state !== "online" || !this.#status.sendsMail) {
			throw new EdgeOfflineError("The edge server is not online");
		}

		const id = transferId();
		const results = new Promise<OutboundRecipientResult[]>((resolve) => {
			const timer = setTimeout(() => this.#settleSend(id, "The edge server did not report the delivery in time"), this.#options.sendTimeoutMs ?? 15 * 60_000);
			this.#sends.set(id, { recipients, resolve, timer });
		});

		this.#send({ t: "send", id, from, domain, recipients, size: raw.byteLength, ...(options.requireTls && { requireTls: true }) });

		for (let offset = 0; offset < raw.byteLength; offset += CHUNK_BYTES) {
			socket.send(chunkFrame(id, raw.subarray(offset, offset + CHUNK_BYTES)));
		}

		this.#send({ t: "send-end", id });
		return await results;
	}

	#settleSend(id: string, retryDetail: string, results?: OutboundRecipientResult[]): void {
		const pending = this.#sends.get(id);

		if (!pending) {
			return;
		}

		this.#sends.delete(id);
		clearTimeout(pending.timer);
		const reported = new Map((results ?? []).map((result) => [result.recipient, result]));
		pending.resolve(pending.recipients.map((recipient) => reported.get(recipient) ?? { recipient, status: "retry", detail: retryDetail }));
	}

	refreshRelay(): void {
		if (this.#status.state !== "online") {
			return;
		}

		const enabled = Boolean(this.#options.mailAppPorts?.());
		this.#send({ t: "relay", enabled });

		if (!enabled) {
			this.#streams.destroyAll();
		}
	}

	async setChallenge(token: string, answer: string | null, timeoutMs = 10_000): Promise<boolean> {
		if (this.#status.state !== "online") {
			return false;
		}

		return await new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				this.#challenges.delete(token);
				resolve(false);
			}, timeoutMs);
			this.#challenges.set(token, () => {
				clearTimeout(timer);
				this.#challenges.delete(token);
				resolve(true);
			});
			this.#send({ t: "challenge", token, answer });
		});
	}

	#openStream(id: string, service: MailAppService, address: string): void {
		const port = this.#options.mailAppPorts?.()?.[service];

		if (!port || this.#streams.has(id) || this.#streams.size >= (this.#options.maxMailAppConnections ?? 1000)) {
			this.#send({ t: "stream-close", id });
			return;
		}

		const socket = createConnection({ host: "127.0.0.1", port });
		socket.write(isIPv6(address) ? `PROXY TCP6 ${address} ::1 1 ${port}\r\n` : `PROXY TCP4 ${address} 127.0.0.1 1 ${port}\r\n`);
		this.#streams.attach(id, socket);
	}

	async refreshHolding(): Promise<void> {
		if (this.#status.state !== "online") {
			return;
		}

		const holding = this.#options.holding?.() ?? null;
		const key = holding?.publicKey ? Buffer.from(holding.publicKey).toString("base64url") : null;

		if (key !== this.#queueKey) {
			this.#queueKey = key;
			this.#send({ t: "queue", key });
		}

		if (!holding || key === null) {
			this.#directoryVersion = null;
			return;
		}

		const salt = this.#salt;
		const addresses = [...new Set((await holding.addresses()).map((email) => email.trim().toLowerCase()))].sort();
		const digests = await Promise.all(addresses.map((email) => addressDigest(salt, email)));
		const version = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}\n${digests.join("\n")}`)))
			.toString("hex")
			.slice(0, 32);

		if (version === this.#directoryVersion || this.#status.state !== "online") {
			return;
		}

		const parts = Math.max(1, Math.ceil(digests.length / DIRECTORY_PART_SIZE));

		if (parts > MAX_DIRECTORY_PARTS) {
			return;
		}

		for (let part = 0; part < parts; part += 1) {
			this.#send({
				t: "directory",
				version,
				salt,
				part,
				parts,
				digests: digests.slice(part * DIRECTORY_PART_SIZE, (part + 1) * DIRECTORY_PART_SIZE),
			});
		}

		this.#directoryVersion = version;
	}

	start(): this {
		this.#stopped = false;
		this.#connect();
		return this;
	}

	stop(): void {
		this.#stopped = true;

		if (this.#retryTimer) {
			clearTimeout(this.#retryTimer);
		}

		this.#teardown();
		this.#setStatus({ state: "offline", connectedAt: null, smtpTlsa: null, daneManaged: false, danePhase: "idle" });
	}

	#setStatus(change: Partial<EdgeStatus>): void {
		this.#status = { ...this.#status, ...change };
		this.#options.onStatus?.(this.status);
	}

	#send(frame: HomeFrame): void {
		if (this.#socket?.readyState === WebSocket.OPEN) {
			this.#socket.send(JSON.stringify(frame));
		}
	}

	#connect(): void {
		if (this.#stopped) {
			return;
		}

		this.#setStatus({ state: "connecting" });
		const socket = new LinkSocket(this.#url.toString(), {
			headers: { Authorization: `Bearer ${this.#options.pairingCode}`, [EDGE_FEATURES_HEADER]: EDGE_FEATURE_REQUIRE_TLS },
			...(this.#options.tls && { tls: this.#options.tls }),
		});
		socket.binaryType = "arraybuffer";
		this.#socket = socket;

		let opened = false;
		socket.addEventListener("open", () => {
			opened = true;
			this.#send({
				t: "hello",
				protocol: EDGE_PROTOCOL_VERSION,
				server: this.#options.serverName,
				maxMessageBytes: this.#options.maxMessageBytes(),
			});
		});
		socket.addEventListener("message", (event) => {
			if (socket === this.#socket) {
				void this.#message(event.data);
			}
		});
		socket.addEventListener("close", (event) => {
			if (socket !== this.#socket) {
				return;
			}

			this.#teardown();
			this.#setStatus({
				state: "offline",
				connectedAt: null,
				smtpTlsa: null,
				daneManaged: false,
				danePhase: "idle",
				error: event.code === 1000 ? null : event.reason || (opened ? "The link to the edge server dropped" : "Could not reach the edge server"),
			});
			this.#scheduleRetry();
		});
	}

	#teardown(): void {
		this.#directoryVersion = null;
		this.#queueKey = undefined;
		this.#streams.destroyAll();

		if (this.#pingTimer) {
			clearInterval(this.#pingTimer);
			this.#pingTimer = null;
		}

		for (const transfer of this.#transfers.values()) {
			for (const chunk of transfer.chunks) {
				chunk.fill(0);
			}
		}

		this.#transfers.clear();

		for (const id of [...this.#sends.keys()]) {
			this.#settleSend(id, "The link to the edge server dropped during delivery");
		}

		const socket = this.#socket;
		this.#socket = null;

		if (socket && socket.readyState <= WebSocket.OPEN) {
			socket.close(1000);
		}
	}

	#scheduleRetry(): void {
		if (this.#stopped) {
			return;
		}

		const delays = this.#options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
		const delay = delays[Math.min(this.#attempt, delays.length - 1)] ?? 60_000;
		this.#attempt += 1;
		this.#retryTimer = setTimeout(() => this.#connect(), delay);
	}

	#fail(reason: string): void {
		this.#setStatus({ error: reason });
		this.#socket?.close(1008, reason);
	}

	#ping(): void {
		const interval = this.#options.pingIntervalMs ?? 30_000;

		if (this.#lastPong && Date.now() - this.#lastPong > interval * 2.5) {
			this.#fail("Edge server stopped answering");
			return;
		}

		this.#send({ t: "ping", at: Date.now() });
	}

	async #message(data: unknown): Promise<void> {
		this.#setStatus({ lastSeenAt: new Date().toISOString() });

		if (data instanceof ArrayBuffer) {
			this.#chunk(new Uint8Array(data));
			return;
		}

		const frame = typeof data === "string" ? parseEdgeFrame(data, this.#options.maxRecipients) : null;

		if (!frame) {
			this.#fail("Edge server sent an invalid frame");
			return;
		}

		switch (frame.t) {
			case "ready": {
				if (frame.protocol !== EDGE_PROTOCOL_VERSION) {
					this.#fail("Edge server speaks another protocol version");
					return;
				}

				this.#attempt = 0;
				this.#lastPong = Date.now();
				this.#canRequireTls = frame.requireTls === true;
				this.#setStatus({
					state: "online",
					hostname: frame.hostname,
					version: frame.version,
					smtpTlsa: frame.smtpTlsa ?? null,
					daneManaged: frame.daneManaged ?? false,
					danePhase: frame.danePhase ?? "idle",
					sendsMail: frame.outbound,
					relaysMailApps: frame.mailApps,
					connectedAt: new Date().toISOString(),
					error: null,
				});
				const interval = this.#options.pingIntervalMs ?? 30_000;
				this.#pingTimer = setInterval(() => this.#ping(), interval);
				this.#ping();
				void this.refreshHolding().catch(() => undefined);
				this.refreshRelay();
				return;
			}
			case "dane-phase":
				this.#setStatus({ danePhase: frame.phase });
				return;
			case "stream-open":
				this.#openStream(frame.id, frame.service, frame.address);
				return;
			case "stream-credit":
				this.#streams.credit(frame.id, frame.bytes);
				return;
			case "stream-close":
				this.#streams.closed(frame.id);
				return;
			case "challenge-set":
				this.#challenges.get(frame.token)?.();
				return;
			case "pong":
				this.#lastPong = Date.now();
				this.#setStatus({ latencyMs: Math.max(0, Date.now() - frame.at) });
				return;
			case "send-result":
				this.#settleSend(frame.id, "The edge server did not report this recipient", frame.results);
				return;
			case "stats":
				this.#options.onEvent?.({ kind: "counters", counters: frame.counters });
				this.#send({ t: "stats-ack", seq: frame.seq });
				return;
			case "rcpt": {
				let decision: "accept" | "reject" | "defer" = "defer";

				try {
					decision = await this.#options.inbound.acceptsRecipient(frame.email);
				} catch {
					decision = "defer";
				}

				if (decision !== "defer") {
					this.#options.onEvent?.({ kind: "recipient", accepted: decision === "accept" });
				}

				this.#send({ t: "rcpt-reply", id: frame.id, decision });
				return;
			}
			case "message": {
				if (this.#transfers.has(frame.id) || this.#transfers.size >= (this.#options.maxTransfers ?? 50) || frame.size > this.#options.maxMessageBytes()) {
					this.#send({ t: "message-reply", id: frame.id, code: 452, text: "4.3.1 Too many messages in transit, retry later" });
					return;
				}

				this.#transfers.set(frame.id, { envelope: frame.envelope, size: frame.size, received: 0, chunks: [] });
				return;
			}
			case "held": {
				if (this.#transfers.has(frame.id) || this.#transfers.size >= (this.#options.maxTransfers ?? 50)) {
					this.#send({ t: "message-reply", id: frame.id, code: 452, text: "4.3.1 Too many messages in transit, retry later" });
					return;
				}

				this.#transfers.set(frame.id, { envelope: null, size: frame.size, received: 0, chunks: [] });
				return;
			}
			case "message-end": {
				const transfer = this.#transfers.get(frame.id);

				if (!transfer) {
					return;
				}

				this.#transfers.delete(frame.id);

				if (transfer.received !== transfer.size) {
					this.#send({ t: "message-reply", id: frame.id, code: 451, text: "4.3.0 Message arrived incomplete, retry later" });
					return;
				}

				const raw = Buffer.concat(transfer.chunks, transfer.size);
				transfer.chunks.length = 0;
				let reply: SmtpReply;
				let bytes = transfer.size;

				try {
					if (transfer.envelope) {
						reply = await this.#options.inbound.receive(transfer.envelope, raw);
					} else {
						const opened = await this.#openHeld(frame.id, raw);
						bytes = opened.raw?.byteLength ?? 0;
						reply = opened.reply ?? (await this.#options.inbound.receive(opened.envelope!, opened.raw!));
						opened.plaintext?.fill(0);
					}
				} catch {
					reply = { code: 451, text: "4.3.0 Message could not be stored, retry later" };
				} finally {
					raw.fill(0);
				}

				this.#options.onEvent?.({ kind: "message", code: reply.code, bytes, held: transfer.envelope === null });
				this.#send({ t: "message-reply", id: frame.id, code: reply.code, text: sanitizeReplyText(reply.text) });
				return;
			}
		}
	}

	async #openHeld(
		id: string,
		sealed: Uint8Array,
	): Promise<{
		reply?: SmtpReply;
		envelope?: InboundEnvelope;
		raw?: Uint8Array;
		plaintext?: Uint8Array;
	}> {
		const holding = this.#options.holding?.();

		if (!holding) {
			return { reply: { code: 451, text: "4.3.0 Held mail cannot be opened yet, retry later" } };
		}

		let plaintext: Uint8Array;

		try {
			plaintext = await openSealedMessage(holding.privateKey, sealed, heldMessageContext(id));
		} catch {
			return { reply: { code: 554, text: "5.7.0 Held message could not be opened" } };
		}

		const unpacked = unpackHeldMessage(plaintext);
		const envelope = unpacked ? parseEnvelope(unpacked.envelope, this.#options.maxRecipients) : null;

		if (!unpacked || !envelope) {
			plaintext.fill(0);
			return { reply: { code: 554, text: "5.7.0 Held message is malformed" } };
		}

		return { envelope, raw: unpacked.raw, plaintext };
	}

	#chunk(frame: Uint8Array): void {
		const parsed = readChunkFrame(frame);

		if (parsed && this.#streams.has(parsed.id)) {
			if (!this.#streams.data(parsed.id, parsed.chunk)) {
				this.#fail("Edge server sent an invalid frame");
			}
			return;
		}

		const transfer = parsed ? this.#transfers.get(parsed.id) : undefined;

		if (!parsed || !transfer) {
			return;
		}

		if (transfer.received + parsed.chunk.byteLength > transfer.size) {
			this.#transfers.delete(parsed.id);
			this.#send({ t: "message-reply", id: parsed.id, code: 552, text: "5.3.4 Message size exceeds fixed limit" });
			return;
		}

		transfer.chunks.push(Uint8Array.from(parsed.chunk));
		transfer.received += parsed.chunk.byteLength;
	}
}

export interface EdgeProbe {
	hostname: string;
	version: string;
	protocol: number;
}

export class EdgeProbeError extends Error {}

export async function probeEdge(address: string, pairingCode: string, options: { timeoutMs?: number; tls?: { ca?: string } } = {}): Promise<EdgeProbe> {
	const url = edgeLinkUrl(address);
	url.protocol = url.protocol === "wss:" ? "https:" : "http:";
	url.pathname = EDGE_PAIR_PATH;
	let response: Response;

	try {
		response = await fetch(url, {
			headers: { Authorization: `Bearer ${pairingCode}` },
			signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
			redirect: "error",
			...(options.tls && { tls: options.tls }),
		});
	} catch {
		throw new EdgeProbeError(`Could not reach an edge server at ${url.host}`);
	}

	if (response.status === 401) {
		throw new EdgeProbeError("The edge server did not accept this pairing code");
	}

	const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;

	if (!response.ok || !body || typeof body.hostname !== "string" || typeof body.version !== "string" || typeof body.protocol !== "number") {
		throw new EdgeProbeError(`${url.host} is not a RabbitMail edge server`);
	}

	if (body.protocol !== EDGE_PROTOCOL_VERSION) {
		throw new EdgeProbeError("The edge server runs an incompatible version, update both servers");
	}

	return { hostname: body.hostname.slice(0, 253), version: body.version.slice(0, 64), protocol: body.protocol };
}
