import type { Socket } from "node:net";
import type { Server, ServerWebSocket } from "bun";
import type {
	InboundEnvelope,
	InboundHandler,
	MailLogValue,
	OutboundRecipientResult,
	OutboundTransport,
	RecipientDecision,
	SmtpReply,
	SmtpTlsMaterial,
} from "@rabbitmail/smtp";
import { smtpTlsaDigest } from "@rabbitmail/smtp";
import {
	CHUNK_BYTES,
	EDGE_LINK_PATH,
	EDGE_PAIR_PATH,
	EDGE_FEATURE_REQUIRE_TLS,
	EDGE_FEATURES_HEADER,
	EDGE_PROTOCOL_VERSION,
	MAX_LINK_BACKLOG_BYTES,
	chunkFrame,
	edgeFeatures,
	pairingDigest,
	TRANSFER_ID_BYTES,
	parseHomeFrame,
	readChunkFrame,
	sanitizeReplyText,
	transferId,
	type EdgeCounters,
	type EdgeFrame,
	type MailAppService,
} from "./protocol.ts";
import { RelayStreams } from "./relay.ts";
import type { EdgeQueue } from "./edge-queue.ts";

export interface EdgeLinkServerOptions {
	hostname: string;
	port: number;
	edgeHostname: string;
	version: string;
	pairingDigest: () => string | null;
	tls?: SmtpTlsMaterial;
	recipientTimeoutMs?: number;
	messageTimeoutMs?: number;
	statsIntervalMs?: number;
	defaultMaxMessageBytes?: number;
	outbound?: OutboundTransport;
	maxConcurrentSends?: number;
	queue?: EdgeQueue;
	drainRetryMs?: number;
	mailApps?: boolean;
	daneManaged?: boolean;
	danePhase?: () => "idle" | "publishing" | "waiting" | "cleaning" | "error";
	log?: (event: string, fields?: Record<string, MailLogValue>) => void;
}

interface LinkData {
	authenticated: true;
	requireTls: boolean;
}

interface OutgoingTransfer {
	from: string;
	domain: string;
	recipients: string[];
	size: number;
	requireTls: boolean;
	received: number;
	chunks: Uint8Array[];
	refusal: string | null;
}

interface Pending<T> {
	resolve(value: T): void;
	timer: Timer;
}

const MAX_CHALLENGES = 20;
const OFFLINE_REPLY: SmtpReply = { code: 451, text: "4.4.1 Mail server temporarily unreachable, retry later" };
const TIMEOUT_REPLY: SmtpReply = { code: 451, text: "4.4.2 Mail server did not answer in time, retry later" };

function timingSafeEqual(left: string, right: string): boolean {
	if (left.length !== right.length) {
		return false;
	}

	let difference = 0;

	for (let index = 0; index < left.length; index += 1) {
		difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
	}

	return difference === 0;
}

export class EdgeLinkServer implements InboundHandler {
	readonly #options: EdgeLinkServerOptions;
	readonly #startedAt = new Date().toISOString();
	readonly #recipients = new Map<string, Pending<RecipientDecision>>();
	readonly #messages = new Map<string, Pending<SmtpReply>>();
	readonly #outgoing = new Map<string, OutgoingTransfer>();
	readonly #challenges = new Map<string, string>();
	readonly #streams = new RelayStreams({
		data: (id, chunk) => this.#home !== null && this.#home.send(chunkFrame(id, chunk)) !== 0,
		credit: (id, bytes) => void this.#send({ t: "stream-credit", id, bytes }),
		close: (id) => void this.#send({ t: "stream-close", id }),
	});
	#relayEnabled = false;
	#sending = 0;
	#server: Server<LinkData> | null = null;
	#home: ServerWebSocket<LinkData> | null = null;
	#ready = false;
	#maxMessageBytes: number;
	#counters: EdgeCounters = { connections: 0, deferredOffline: 0, held: 0 };
	#unsent: EdgeCounters = { connections: 0, deferredOffline: 0, held: 0 };
	#directory: { version: string; salt: string; parts: Array<string[] | undefined>; received: number } | null = null;
	#draining = false;
	#drainAfter = 0;
	#inFlight: { seq: number; counters: EdgeCounters } | null = null;
	#seq = 0;
	#statsTimer: Timer | null = null;

	constructor(options: EdgeLinkServerOptions) {
		this.#options = options;
		this.#maxMessageBytes = options.defaultMaxMessageBytes ?? 32 * 1024 * 1024;
	}

	get linked(): boolean {
		return this.#home !== null && this.#ready;
	}

	get maxMessageBytes(): number {
		return this.#maxMessageBytes;
	}

	get counters(): EdgeCounters {
		return { ...this.#counters };
	}

	get sendsMail(): boolean {
		return this.#options.outbound !== undefined;
	}

	get mailAppConnections(): number {
		return this.#streams.size;
	}

	challengeResponse(token: string): string | null {
		return this.#challenges.get(token) ?? null;
	}

	openStream(service: MailAppService, address: string, socket: Socket): boolean {
		if (!this.linked || !this.#options.mailApps || !this.#relayEnabled) {
			return false;
		}

		const id = transferId();

		if (!this.#send({ t: "stream-open", id, service, address })) {
			return false;
		}

		this.#streams.attach(id, socket);
		return true;
	}

	get port(): number {
		return this.#server?.port ?? 0;
	}

	#log(event: string, fields: Record<string, MailLogValue> = {}): void {
		this.#options.log?.(event, fields);
	}

	#count(key: keyof EdgeCounters): void {
		this.#counters[key] += 1;
		this.#unsent[key] += 1;
	}

	countConnection(): void {
		this.#count("connections");
	}

	start(): this {
		this.#serve();
		this.#statsTimer = setInterval(() => {
			this.#sendStats();
			void this.#drain();
		}, this.#options.statsIntervalMs ?? 30_000);
		this.#statsTimer.unref();
		return this;
	}

	updateTls(tls: SmtpTlsMaterial): void {
		this.#options.tls = tls;

		if (this.#server) {
			this.#server.stop(true);
			this.#serve();
		}
	}

	updateDanePhase(phase: "idle" | "publishing" | "waiting" | "cleaning" | "error"): void {
		this.#send({ t: "dane-phase", phase });
	}

	#serve(): void {
		this.#server = Bun.serve<LinkData>({
			hostname: this.#options.hostname,
			port: this.#options.port,
			...(this.#options.tls && { tls: this.#options.tls }),
			fetch: async (request, server) => {
				const url = new URL(request.url);

				if (url.pathname === "/health") {
					return Response.json({ status: "ok", linked: this.linked });
				}

				if (url.pathname !== EDGE_LINK_PATH && url.pathname !== EDGE_PAIR_PATH) {
					return new Response("Not found", { status: 404 });
				}

				if (!(await this.#authorized(request))) {
					this.#log("edge.link", { result: "refused", remote: server.requestIP(request)?.address ?? "unknown" });
					return Response.json({ error: "Pairing code is incorrect" }, { status: 401 });
				}

				if (url.pathname === EDGE_PAIR_PATH) {
					return Response.json({
						hostname: this.#options.edgeHostname,
						version: this.#options.version,
						protocol: EDGE_PROTOCOL_VERSION,
					});
				}

				const features = edgeFeatures(request.headers.get(EDGE_FEATURES_HEADER));
				return server.upgrade(request, { data: { authenticated: true, requireTls: features.has(EDGE_FEATURE_REQUIRE_TLS) } })
					? undefined
					: new Response("Upgrade required", { status: 426 });
			},
			websocket: {
				maxPayloadLength: CHUNK_BYTES + TRANSFER_ID_BYTES + 1024,
				idleTimeout: 120,
				backpressureLimit: MAX_LINK_BACKLOG_BYTES,
				open: (socket) => this.#open(socket),
				message: (socket, message) => this.#message(socket, message),
				close: (socket) => this.#close(socket),
			},
		});
	}

	stop(): void {
		if (this.#statsTimer) {
			clearInterval(this.#statsTimer);
		}

		this.#home?.close(1001, "Edge server stopping");
		this.#server?.stop(true);
		this.#server = null;
	}

	async #authorized(request: Request): Promise<boolean> {
		const expected = this.#options.pairingDigest();
		const header = request.headers.get("authorization") ?? "";
		const match = /^Bearer (rme_[A-Za-z0-9_-]{43})$/u.exec(header);

		if (!expected || !match) {
			return false;
		}

		return timingSafeEqual(await pairingDigest(match[1] as string), expected);
	}

	#open(socket: ServerWebSocket<LinkData>): void {
		if (this.#home) {
			this.#home.close(4000, "Replaced by a newer connection");
			this.#detach();
		}

		this.#home = socket;
		this.#ready = false;
		this.#log("edge.link", { result: "connected", remote: socket.remoteAddress });
	}

	#send(frame: EdgeFrame): boolean {
		return this.#home !== null && this.#home.send(JSON.stringify(frame)) !== 0;
	}

	#message(socket: ServerWebSocket<LinkData>, raw: string | Buffer): void {
		if (socket !== this.#home) {
			return;
		}

		if (typeof raw !== "string") {
			this.#outgoingChunk(socket, raw);
			return;
		}

		const frame = parseHomeFrame(raw);

		if (!frame) {
			socket.close(1008, "Invalid frame");
			return;
		}

		switch (frame.t) {
			case "hello":
				if (frame.protocol !== EDGE_PROTOCOL_VERSION) {
					socket.close(4001, "Unsupported protocol version");
					return;
				}

				this.#maxMessageBytes = frame.maxMessageBytes;
				this.#ready = true;
				this.#send({
					t: "ready",
					protocol: EDGE_PROTOCOL_VERSION,
					hostname: this.#options.edgeHostname,
					version: this.#options.version,
					startedAt: this.#startedAt,
					outbound: this.sendsMail,
					mailApps: this.#options.mailApps ?? false,
					smtpTlsa: this.#options.tls ? smtpTlsaDigest(this.#options.tls.cert) : null,
					daneManaged: this.#options.daneManaged ?? false,
					danePhase: this.#options.danePhase?.() ?? "idle",
					...(socket.data.requireTls && { requireTls: true }),
				});
				this.#inFlight = null;
				this.#directory = null;
				this.#drainAfter = 0;
				this.#sendStats();
				this.#log("edge.link", { result: "ready", home: frame.server });
				void this.#drain();
				return;
			case "relay":
				this.#relayEnabled = frame.enabled;

				if (!frame.enabled) {
					this.#streams.destroyAll();
				}
				return;
			case "challenge":
				if (frame.answer === null) {
					this.#challenges.delete(frame.token);
				} else if (this.#challenges.size < MAX_CHALLENGES) {
					this.#challenges.set(frame.token, frame.answer);
				}

				this.#send({ t: "challenge-set", token: frame.token });
				return;
			case "stream-credit":
				this.#streams.credit(frame.id, frame.bytes);
				return;
			case "stream-close":
				this.#streams.closed(frame.id);
				return;
			case "queue":
				void this.#options.queue?.setKey(frame.key).catch((error: unknown) => this.#queueError(error));
				return;
			case "directory":
				this.#directoryPart(frame);
				return;
			case "rcpt-reply":
				this.#settle(this.#recipients, frame.id, frame.decision);
				return;
			case "message-reply":
				this.#settle(this.#messages, frame.id, { code: frame.code, text: frame.text });
				return;
			case "stats-ack":
				if (this.#inFlight?.seq === frame.seq) {
					this.#inFlight = null;
				}
				return;
			case "ping":
				this.#send({ t: "pong", at: frame.at });
				return;
			case "send":
				if (!this.#ready || this.#outgoing.has(frame.id)) {
					socket.close(1008, "Invalid frame");
					return;
				}

				this.#outgoing.set(frame.id, {
					from: frame.from,
					domain: frame.domain,
					recipients: frame.recipients,
					size: frame.size,
					requireTls: frame.requireTls === true,
					received: 0,
					chunks: [],
					refusal: this.#refusal(),
				});
				return;
			case "send-end":
				void this.#finishSend(socket, frame.id);
				return;
		}
	}

	#queueError(error: unknown): void {
		this.#log("edge.queue", { result: "error", detail: error instanceof Error ? error.message : "unknown" });
	}

	#directoryPart(frame: { version: string; salt: string; part: number; parts: number; digests: string[] }): void {
		if (!this.#directory || this.#directory.version !== frame.version || this.#directory.parts.length !== frame.parts) {
			this.#directory = { version: frame.version, salt: frame.salt, parts: new Array(frame.parts), received: 0 };
		}

		const directory = this.#directory;

		if (directory.salt !== frame.salt || directory.parts[frame.part]) {
			return;
		}

		directory.parts[frame.part] = frame.digests;
		directory.received += 1;

		if (directory.received === frame.parts) {
			this.#directory = null;
			void this.#options.queue
				?.setDirectory({
					version: directory.version,
					salt: directory.salt,
					digests: directory.parts.flatMap((part) => part ?? []),
				})
				.catch((error: unknown) => this.#queueError(error));
		}
	}

	async #drain(): Promise<void> {
		const queue = this.#options.queue;

		if (!queue || this.#draining || !this.linked || queue.count === 0 || Date.now() < this.#drainAfter) {
			return;
		}

		this.#draining = true;

		try {
			for (const message of queue.list()) {
				const home = this.#home;

				if (!this.linked || !home) {
					return;
				}

				const sealed = await queue.read(message.id);
				const reply = this.#await(this.#messages, message.id, this.#options.messageTimeoutMs ?? 300_000, TIMEOUT_REPLY);
				let sent = this.#send({ t: "held", id: message.id, size: sealed.byteLength });

				for (let offset = 0; sent && offset < sealed.byteLength; offset += CHUNK_BYTES) {
					sent = home.send(chunkFrame(message.id, sealed.subarray(offset, offset + CHUNK_BYTES))) !== 0;
				}

				if (!sent || !this.#send({ t: "message-end", id: message.id })) {
					this.#settle(this.#messages, message.id, OFFLINE_REPLY);
				}

				const answer = await reply;

				if (answer.code >= 400 && answer.code < 500) {
					this.#drainAfter = Date.now() + (this.#options.drainRetryMs ?? 60_000);
					return;
				}

				await queue.release(message.id);
				this.#log("edge.queue", { result: answer.code < 300 ? "delivered" : "rejected", code: answer.code });
			}
		} catch (error) {
			this.#queueError(error);
			this.#drainAfter = Date.now() + (this.#options.drainRetryMs ?? 60_000);
		} finally {
			this.#draining = false;
		}
	}

	#refusal(): string | null {
		if (!this.#options.outbound) {
			return "This edge server does not send mail";
		}

		const limit = this.#options.maxConcurrentSends ?? 20;
		let waiting = 0;

		for (const transfer of this.#outgoing.values()) {
			if (transfer.refusal === null) {
				waiting += 1;
			}
		}

		return this.#sending + waiting >= limit ? "Edge server is busy, retry later" : null;
	}

	#outgoingChunk(socket: ServerWebSocket<LinkData>, raw: Buffer): void {
		const parsed = readChunkFrame(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));

		if (parsed && this.#streams.has(parsed.id)) {
			if (!this.#streams.data(parsed.id, parsed.chunk)) {
				socket.close(1008, "Invalid frame");
			}
			return;
		}

		const transfer = parsed ? this.#outgoing.get(parsed.id) : undefined;

		if (!parsed || !transfer) {
			socket.close(1008, "Invalid frame");
			return;
		}

		if (transfer.received + parsed.chunk.byteLength > transfer.size) {
			socket.close(1008, "Message is larger than announced");
			return;
		}

		transfer.received += parsed.chunk.byteLength;

		if (transfer.refusal === null) {
			transfer.chunks.push(Uint8Array.from(parsed.chunk));
		}
	}

	async #finishSend(socket: ServerWebSocket<LinkData>, id: string): Promise<void> {
		const transfer = this.#outgoing.get(id);

		if (!transfer) {
			socket.close(1008, "Invalid frame");
			return;
		}

		this.#outgoing.delete(id);
		let results: OutboundRecipientResult[];

		if (transfer.refusal !== null || transfer.received !== transfer.size || !this.#options.outbound) {
			const detail = transfer.refusal ?? "Message arrived incomplete, retry later";
			results = transfer.recipients.map((recipient) => ({ recipient, status: "retry", detail }));
		} else {
			const raw = Buffer.concat(transfer.chunks, transfer.size);
			transfer.chunks.length = 0;
			this.#sending += 1;

			try {
				results = await this.#options.outbound.deliver(
					transfer.from,
					transfer.domain,
					transfer.recipients,
					raw,
					transfer.requireTls ? { requireTls: true } : undefined,
				);
			} catch (error) {
				const detail = error instanceof Error ? error.message : "Delivery failed";
				results = transfer.recipients.map((recipient) => ({ recipient, status: "retry", detail }));
			} finally {
				this.#sending -= 1;
				raw.fill(0);
			}

			this.#log("edge.send", {
				domain: transfer.domain,
				recipients: transfer.recipients.length,
				delivered: results.filter((result) => result.status === "delivered").length,
				bytes: transfer.size,
			});
		}

		const wanted = new Set(transfer.recipients);
		this.#send({
			t: "send-result",
			id,
			results: results
				.filter((result) => wanted.has(result.recipient))
				.map((result) => ({ ...result, detail: sanitizeReplyText(result.detail).slice(0, 300) })),
		});
	}

	#close(socket: ServerWebSocket<LinkData>): void {
		if (socket !== this.#home) {
			return;
		}

		this.#detach();
		this.#log("edge.link", { result: "disconnected" });
	}

	#detach(): void {
		this.#home = null;
		this.#ready = false;
		this.#relayEnabled = false;
		this.#challenges.clear();
		this.#streams.destroyAll();

		if (this.#inFlight) {
			this.#unsent.connections += this.#inFlight.counters.connections;
			this.#unsent.deferredOffline += this.#inFlight.counters.deferredOffline;
			this.#unsent.held += this.#inFlight.counters.held;
			this.#inFlight = null;
		}

		for (const id of [...this.#recipients.keys()]) {
			this.#settle(this.#recipients, id, "defer");
		}

		for (const id of [...this.#messages.keys()]) {
			this.#settle(this.#messages, id, OFFLINE_REPLY);
		}

		for (const transfer of this.#outgoing.values()) {
			for (const chunk of transfer.chunks) {
				chunk.fill(0);
			}
		}

		this.#outgoing.clear();
	}

	#sendStats(): void {
		if (!this.linked || this.#inFlight) {
			return;
		}

		if (this.#unsent.connections === 0 && this.#unsent.deferredOffline === 0 && this.#unsent.held === 0) {
			return;
		}

		this.#seq += 1;
		this.#inFlight = { seq: this.#seq, counters: this.#unsent };
		this.#unsent = { connections: 0, deferredOffline: 0, held: 0 };
		this.#send({ t: "stats", seq: this.#seq, counters: this.#inFlight.counters });
	}

	#settle<T>(pending: Map<string, Pending<T>>, id: string, value: T): void {
		const entry = pending.get(id);

		if (entry) {
			pending.delete(id);
			clearTimeout(entry.timer);
			entry.resolve(value);
		}
	}

	#await<T>(pending: Map<string, Pending<T>>, id: string, timeoutMs: number, fallback: T): Promise<T> {
		return new Promise<T>((resolve) => {
			const timer = setTimeout(() => this.#settle(pending, id, fallback), timeoutMs);
			pending.set(id, { resolve, timer });
		});
	}

	async #hold(envelope: InboundEnvelope, raw: Uint8Array): Promise<SmtpReply> {
		const queue = this.#options.queue;

		if (queue?.active && raw.byteLength <= this.#maxMessageBytes) {
			try {
				const id = await queue.hold(envelope, raw);

				if (id) {
					this.#count("held");
					this.#log("edge.queue", { result: "held", recipients: envelope.recipients.length, bytes: raw.byteLength });
					return { code: 250, text: `2.0.0 Held for delivery as ${id}` };
				}

				this.#log("edge.queue", { result: "full" });
			} catch (error) {
				this.#queueError(error);
			}
		}

		this.#count("deferredOffline");
		return OFFLINE_REPLY;
	}

	async acceptsRecipient(email: string): Promise<RecipientDecision> {
		if (!this.linked) {
			const queue = this.#options.queue;

			if (queue?.active && (await queue.knows(email).catch(() => false))) {
				return "accept";
			}

			this.#count("deferredOffline");
			return "defer";
		}

		const id = transferId();
		const reply = this.#await(this.#recipients, id, this.#options.recipientTimeoutMs ?? 15_000, "defer" as RecipientDecision);

		if (!this.#send({ t: "rcpt", id, email })) {
			this.#settle(this.#recipients, id, "defer");
		}

		return await reply;
	}

	async receive(envelope: InboundEnvelope, raw: Uint8Array): Promise<SmtpReply> {
		if (!this.linked || !this.#home) {
			return await this.#hold(envelope, raw);
		}

		if (raw.byteLength > this.#maxMessageBytes) {
			return { code: 552, text: "5.3.4 Message size exceeds fixed limit" };
		}

		const id = transferId();
		const reply = this.#await(this.#messages, id, this.#options.messageTimeoutMs ?? 300_000, TIMEOUT_REPLY);
		const home = this.#home;
		let sent = this.#send({
			t: "message",
			id,
			envelope: {
				sender: envelope.sender,
				recipients: envelope.recipients,
				remoteAddress: envelope.remoteAddress,
				helo: envelope.helo,
				secure: envelope.secure ?? false,
			},
			size: raw.byteLength,
		});

		for (let offset = 0; sent && offset < raw.byteLength; offset += CHUNK_BYTES) {
			sent = home.send(chunkFrame(id, raw.subarray(offset, offset + CHUNK_BYTES))) !== 0;
		}

		if (!sent || !this.#send({ t: "message-end", id })) {
			this.#settle(this.#messages, id, OFFLINE_REPLY);
		}

		return await reply;
	}
}
