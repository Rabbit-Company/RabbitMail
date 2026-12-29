import { isIP } from "node:net";
import type { InboundEnvelope, OutboundRecipientResult, RecipientDecision } from "@rabbitmail/smtp";

export const EDGE_PROTOCOL_VERSION = 2;
export const EDGE_LINK_PATH = "/link";
export const EDGE_PAIR_PATH = "/pair";
export const EDGE_FEATURES_HEADER = "RabbitMail-Link-Features";
export const EDGE_FEATURE_REQUIRE_TLS = "require-tls";

export function edgeFeatures(header: string | null): Set<string> {
	return new Set(
		(header ?? "")
			.slice(0, 1024)
			.split(",")
			.map((feature) => feature.trim().toLowerCase())
			.filter((feature) => /^[a-z0-9-]{1,32}$/u.test(feature)),
	);
}
export const EDGE_LINK_PORT = 8025;
export const CHUNK_BYTES = 256 * 1024;
export const TRANSFER_ID_BYTES = 16;
export const MAX_SEND_RECIPIENTS = 100;
export const DIRECTORY_PART_SIZE = 5000;
export const MAX_DIRECTORY_PARTS = 200;
export const MAX_QUEUE_KEY_LENGTH = 4096;
export const MAX_SEND_BYTES = 160 * 1024 * 1024;
export const RELAY_WINDOW_BYTES = 256 * 1024;
export const MAX_RELAY_BACKLOG_BYTES = RELAY_WINDOW_BYTES + 1024 * 1024;
export const MAX_LINK_BACKLOG_BYTES = 256 * 1024 * 1024;

export const MAIL_APP_SERVICES = ["imap", "submissions", "submission"] as const;
export type MailAppService = (typeof MAIL_APP_SERVICES)[number];

export type RelayFrame = { t: "stream-credit"; id: string; bytes: number } | { t: "stream-close"; id: string };

export interface EdgeCounters {
	connections: number;
	deferredOffline: number;
	held: number;
}

export type HomeFrame =
	| { t: "hello"; protocol: number; server: string; maxMessageBytes: number }
	| { t: "rcpt-reply"; id: string; decision: RecipientDecision }
	| { t: "message-reply"; id: string; code: number; text: string }
	| { t: "stats-ack"; seq: number }
	| { t: "ping"; at: number }
	| { t: "send"; id: string; from: string; domain: string; recipients: string[]; size: number; requireTls?: boolean }
	| { t: "send-end"; id: string }
	| RelayFrame
	| { t: "relay"; enabled: boolean }
	| { t: "challenge"; token: string; answer: string | null }
	| { t: "queue"; key: string | null }
	| { t: "directory"; version: string; salt: string; part: number; parts: number; digests: string[] };

export type EdgeFrame =
	| {
			t: "ready";
			protocol: number;
			hostname: string;
			version: string;
			startedAt: string;
			outbound: boolean;
			mailApps: boolean;
			smtpTlsa?: string | null;
			daneManaged?: boolean;
			danePhase?: "idle" | "publishing" | "waiting" | "cleaning" | "error";
			requireTls?: boolean;
	  }
	| { t: "dane-phase"; phase: "idle" | "publishing" | "waiting" | "cleaning" | "error" }
	| RelayFrame
	| { t: "stream-open"; id: string; service: MailAppService; address: string }
	| { t: "challenge-set"; token: string }
	| { t: "rcpt"; id: string; email: string }
	| { t: "message"; id: string; envelope: InboundEnvelope; size: number }
	| { t: "message-end"; id: string }
	| { t: "stats"; seq: number; counters: EdgeCounters }
	| { t: "pong"; at: number }
	| { t: "send-result"; id: string; results: OutboundRecipientResult[] }
	| { t: "held"; id: string; size: number };

type Fields = Record<string, unknown>;

function object(value: unknown): Fields | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

function exactKeys(value: Fields, keys: string[]): boolean {
	const actual = Object.keys(value);
	return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function text(value: unknown, maximum: number): value is string {
	return typeof value === "string" && value.length <= maximum && !/[\r\n\0]/u.test(value);
}

function count(value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
}

export function validTransferId(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
}

function address(value: unknown, allowEmpty: boolean): value is string {
	return text(value, 320) && ((allowEmpty && value === "") || /^[\x21-\x7e]+@[\x21-\x7e]+$/u.test(value));
}

function domainName(value: unknown): value is string {
	return typeof value === "string" && value.length <= 253 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu.test(value);
}

function sendRecipients(value: unknown, domain: string): value is string[] {
	return (
		Array.isArray(value) &&
		value.length >= 1 &&
		value.length <= MAX_SEND_RECIPIENTS &&
		value.every(
			(recipient) =>
				address(recipient, false) && (recipient as string).slice((recipient as string).lastIndexOf("@") + 1).toLowerCase() === domain.toLowerCase(),
		)
	);
}

function validDigest(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{22}$/u.test(value);
}

function validToken(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

function relayFrame(frame: Fields): RelayFrame | null {
	if (frame.t === "stream-credit") {
		return exactKeys(frame, ["t", "id", "bytes"]) && validTransferId(frame.id) && count(frame.bytes, MAX_RELAY_BACKLOG_BYTES) ? (frame as RelayFrame) : null;
	}

	return exactKeys(frame, ["t", "id"]) && validTransferId(frame.id) ? (frame as RelayFrame) : null;
}

function decision(value: unknown): value is RecipientDecision {
	return value === "accept" || value === "reject" || value === "defer";
}

function parseJson(raw: string): Fields | null {
	try {
		return object(JSON.parse(raw));
	} catch {
		return null;
	}
}

export function sanitizeReplyText(value: string): string {
	return value.replace(/[\r\n\0]/gu, " ").slice(0, 500);
}

export function parseHomeFrame(raw: string): HomeFrame | null {
	const frame = parseJson(raw);

	if (!frame) {
		return null;
	}

	switch (frame.t) {
		case "hello":
			return exactKeys(frame, ["t", "protocol", "server", "maxMessageBytes"]) &&
				count(frame.protocol) &&
				text(frame.server, 255) &&
				count(frame.maxMessageBytes, 1024 ** 3)
				? (frame as HomeFrame)
				: null;
		case "rcpt-reply":
			return exactKeys(frame, ["t", "id", "decision"]) && validTransferId(frame.id) && decision(frame.decision) ? (frame as HomeFrame) : null;
		case "message-reply":
			return exactKeys(frame, ["t", "id", "code", "text"]) &&
				validTransferId(frame.id) &&
				Number.isSafeInteger(frame.code) &&
				(frame.code as number) >= 200 &&
				(frame.code as number) <= 599 &&
				typeof frame.text === "string"
				? { t: "message-reply", id: frame.id as string, code: frame.code as number, text: sanitizeReplyText(frame.text as string) }
				: null;
		case "stream-credit":
		case "stream-close":
			return relayFrame(frame);
		case "relay":
			return exactKeys(frame, ["t", "enabled"]) && typeof frame.enabled === "boolean" ? (frame as HomeFrame) : null;
		case "challenge":
			return exactKeys(frame, ["t", "token", "answer"]) &&
				validToken(frame.token) &&
				(frame.answer === null || (typeof frame.answer === "string" && /^[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{43}$/u.test(frame.answer)))
				? (frame as HomeFrame)
				: null;
		case "stats-ack":
			return exactKeys(frame, ["t", "seq"]) && count(frame.seq) ? (frame as HomeFrame) : null;
		case "ping":
			return exactKeys(frame, ["t", "at"]) && count(frame.at) ? (frame as HomeFrame) : null;
		case "send":
			return (exactKeys(frame, ["t", "id", "from", "domain", "recipients", "size"]) ||
				(exactKeys(frame, ["t", "id", "from", "domain", "recipients", "size", "requireTls"]) && typeof frame.requireTls === "boolean")) &&
				validTransferId(frame.id) &&
				address(frame.from, true) &&
				domainName(frame.domain) &&
				sendRecipients(frame.recipients, frame.domain) &&
				count(frame.size, MAX_SEND_BYTES)
				? (frame as HomeFrame)
				: null;
		case "send-end":
			return exactKeys(frame, ["t", "id"]) && validTransferId(frame.id) ? (frame as HomeFrame) : null;
		case "queue":
			return exactKeys(frame, ["t", "key"]) &&
				(frame.key === null || (typeof frame.key === "string" && frame.key.length <= MAX_QUEUE_KEY_LENGTH && /^[A-Za-z0-9_-]+$/u.test(frame.key)))
				? (frame as HomeFrame)
				: null;
		case "directory":
			return exactKeys(frame, ["t", "version", "salt", "part", "parts", "digests"]) &&
				validTransferId(frame.version) &&
				validDigest(frame.salt) &&
				count(frame.parts, MAX_DIRECTORY_PARTS) &&
				frame.parts >= 1 &&
				count(frame.part, frame.parts - 1) &&
				Array.isArray(frame.digests) &&
				frame.digests.length <= DIRECTORY_PART_SIZE &&
				frame.digests.every(validDigest)
				? (frame as HomeFrame)
				: null;
		default:
			return null;
	}
}

function sendResults(value: unknown): OutboundRecipientResult[] | null {
	if (!Array.isArray(value) || value.length > MAX_SEND_RECIPIENTS) {
		return null;
	}

	const results: OutboundRecipientResult[] = [];

	for (const entry of value) {
		const source = object(entry);

		if (
			!source ||
			!exactKeys(source, ["recipient", "status", "detail"]) ||
			!address(source.recipient, false) ||
			(source.status !== "delivered" && source.status !== "retry" && source.status !== "failed") ||
			typeof source.detail !== "string"
		) {
			return null;
		}

		results.push({
			recipient: source.recipient as string,
			status: source.status,
			detail: sanitizeReplyText(source.detail as string).slice(0, 300),
		});
	}

	return results;
}

export function parseEnvelope(value: unknown, maxRecipients: number): InboundEnvelope | null {
	const source = object(value);

	if (
		!source ||
		!exactKeys(source, ["sender", "recipients", "remoteAddress", "helo", "secure"]) ||
		!address(source.sender, true) ||
		!Array.isArray(source.recipients) ||
		source.recipients.length < 1 ||
		source.recipients.length > maxRecipients ||
		!source.recipients.every((recipient) => address(recipient, false)) ||
		!text(source.remoteAddress, 64) ||
		!text(source.helo, 255) ||
		typeof source.secure !== "boolean"
	) {
		return null;
	}

	return {
		sender: source.sender as string,
		recipients: [...(source.recipients as string[])],
		remoteAddress: source.remoteAddress as string,
		helo: source.helo as string,
		secure: source.secure,
	};
}

export function parseEdgeFrame(raw: string, maxRecipients: number): EdgeFrame | null {
	const frame = parseJson(raw);

	if (!frame) {
		return null;
	}

	switch (frame.t) {
		case "ready":
			return (exactKeys(frame, ["t", "protocol", "hostname", "version", "startedAt", "outbound", "mailApps"]) ||
				exactKeys(frame, ["t", "protocol", "hostname", "version", "startedAt", "outbound", "mailApps", "smtpTlsa"]) ||
				exactKeys(frame, ["t", "protocol", "hostname", "version", "startedAt", "outbound", "mailApps", "smtpTlsa", "daneManaged"]) ||
				exactKeys(frame, ["t", "protocol", "hostname", "version", "startedAt", "outbound", "mailApps", "smtpTlsa", "daneManaged", "danePhase"]) ||
				exactKeys(frame, [
					"t",
					"protocol",
					"hostname",
					"version",
					"startedAt",
					"outbound",
					"mailApps",
					"smtpTlsa",
					"daneManaged",
					"danePhase",
					"requireTls",
				])) &&
				count(frame.protocol) &&
				text(frame.hostname, 253) &&
				text(frame.version, 64) &&
				text(frame.startedAt, 32) &&
				typeof frame.outbound === "boolean" &&
				typeof frame.mailApps === "boolean" &&
				(frame.smtpTlsa === undefined || frame.smtpTlsa === null || (typeof frame.smtpTlsa === "string" && /^[a-f0-9]{64}$/u.test(frame.smtpTlsa))) &&
				(frame.daneManaged === undefined || typeof frame.daneManaged === "boolean") &&
				(frame.requireTls === undefined || typeof frame.requireTls === "boolean") &&
				(frame.danePhase === undefined || ["idle", "publishing", "waiting", "cleaning", "error"].includes(frame.danePhase as string))
				? (frame as EdgeFrame)
				: null;
		case "dane-phase":
			return exactKeys(frame, ["t", "phase"]) && ["idle", "publishing", "waiting", "cleaning", "error"].includes(frame.phase as string)
				? (frame as EdgeFrame)
				: null;
		case "stream-credit":
		case "stream-close":
			return relayFrame(frame);
		case "stream-open":
			return exactKeys(frame, ["t", "id", "service", "address"]) &&
				validTransferId(frame.id) &&
				MAIL_APP_SERVICES.includes(frame.service as MailAppService) &&
				typeof frame.address === "string" &&
				isIP(frame.address) !== 0
				? (frame as EdgeFrame)
				: null;
		case "challenge-set":
			return exactKeys(frame, ["t", "token"]) && validToken(frame.token) ? (frame as EdgeFrame) : null;
		case "rcpt":
			return exactKeys(frame, ["t", "id", "email"]) && validTransferId(frame.id) && address(frame.email, false) ? (frame as EdgeFrame) : null;
		case "message": {
			const parsed = parseEnvelope(frame.envelope, maxRecipients);
			return exactKeys(frame, ["t", "id", "envelope", "size"]) && validTransferId(frame.id) && parsed && count(frame.size)
				? { t: "message", id: frame.id as string, envelope: parsed, size: frame.size as number }
				: null;
		}
		case "message-end":
			return exactKeys(frame, ["t", "id"]) && validTransferId(frame.id) ? (frame as EdgeFrame) : null;
		case "stats": {
			const counters = object(frame.counters);
			return exactKeys(frame, ["t", "seq", "counters"]) &&
				count(frame.seq) &&
				counters &&
				exactKeys(counters, ["connections", "deferredOffline", "held"]) &&
				count(counters.connections, 1e12) &&
				count(counters.deferredOffline, 1e12) &&
				count(counters.held, 1e12)
				? (frame as EdgeFrame)
				: null;
		}
		case "pong":
			return exactKeys(frame, ["t", "at"]) && count(frame.at) ? (frame as EdgeFrame) : null;
		case "held":
			return exactKeys(frame, ["t", "id", "size"]) && validTransferId(frame.id) && count(frame.size, MAX_SEND_BYTES) ? (frame as EdgeFrame) : null;
		case "send-result": {
			const results = sendResults(frame.results);
			return exactKeys(frame, ["t", "id", "results"]) && validTransferId(frame.id) && results ? { t: "send-result", id: frame.id as string, results } : null;
		}
		default:
			return null;
	}
}

export function transferId(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(TRANSFER_ID_BYTES))).toString("hex");
}

export function chunkFrame(id: string, chunk: Uint8Array): Uint8Array<ArrayBuffer> {
	const frame = new Uint8Array(TRANSFER_ID_BYTES + chunk.byteLength);
	frame.set(Buffer.from(id, "hex"));
	frame.set(chunk, TRANSFER_ID_BYTES);
	return frame;
}

export function readChunkFrame(frame: Uint8Array): { id: string; chunk: Uint8Array } | null {
	if (frame.byteLength <= TRANSFER_ID_BYTES || frame.byteLength > TRANSFER_ID_BYTES + CHUNK_BYTES) {
		return null;
	}

	return {
		id: Buffer.from(frame.subarray(0, TRANSFER_ID_BYTES)).toString("hex"),
		chunk: frame.subarray(TRANSFER_ID_BYTES),
	};
}

export function deniedAddress(email: string): string {
	return `deny ${email.trim().toLowerCase()}`;
}

export async function addressDigest(salt: string, email: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${email.trim().toLowerCase()}`));
	return Buffer.from(digest).toString("base64url").slice(0, 22);
}

export async function pairingDigest(code: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
	return Buffer.from(digest).toString("hex");
}

export function newPairingCode(): string {
	return `rme_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}

export function validPairingCode(value: unknown): value is string {
	return typeof value === "string" && /^rme_[A-Za-z0-9_-]{43}$/u.test(value);
}

export function loopbackHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
	return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host);
}

export function edgeLinkUrl(value: string): URL {
	const input = value.trim();
	const url = new URL(/^[a-z]+:\/\//iu.test(input) ? input : `wss://${input}`);

	if (url.protocol === "https:") {
		url.protocol = "wss:";
	} else if (url.protocol === "http:") {
		url.protocol = "ws:";
	}

	if (url.protocol !== "wss:" && url.protocol !== "ws:") {
		throw new TypeError("Edge server address must be a host name or a wss:// address");
	}

	if (url.protocol === "ws:" && !loopbackHost(url.hostname)) {
		throw new TypeError("Edge servers must be reached over TLS");
	}

	if (url.username || url.password || url.search || url.hash) {
		throw new TypeError("Edge server address is invalid");
	}

	if (!url.port) {
		url.port = String(EDGE_LINK_PORT);
	}

	url.pathname = EDGE_LINK_PATH;
	return url;
}
