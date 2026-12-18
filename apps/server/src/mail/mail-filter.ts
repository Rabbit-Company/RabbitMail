import { request } from "node:http";
import { request as secureRequest } from "node:https";
import type { InboundEnvelope } from "../services/inbound-mail-delivery.ts";

export interface SpamSymbol {
	name: string;
	score: number;
	options: string[];
}

export interface SpamScan {
	action: string;
	score: number | null;
	requiredScore: number | null;
	symbols: SpamSymbol[];
}

export interface MailFilterVerdict {
	action: "accept" | "reject" | "tempfail";
	junk: boolean;
	headers: string[];
	message: string;
	scan?: SpamScan;
}

export interface MailFilter {
	check(envelope: InboundEnvelope, raw: Uint8Array, queueId: string): Promise<MailFilterVerdict>;
}

export interface RspamdMailFilterOptions {
	url: string;
	password?: string;
	timeoutMs?: number;
	onError?: "tempfail" | "accept";
	serverName: string;
}

interface RspamdHeader {
	value?: unknown;
}

interface RspamdResponse {
	action?: unknown;
	score?: unknown;
	required_score?: unknown;
	messages?: { smtp_message?: unknown };
	symbols?: Record<string, { score?: unknown; options?: unknown }>;
	milter?: { add_headers?: Record<string, unknown> };
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function printable(value: string, maximum: number): string {
	return value
		.replace(/[^\x20-\x7e]+/gu, " ")
		.trim()
		.slice(0, maximum);
}

function clientAddress(value: string): string {
	return value.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/iu, "");
}

function headerLine(name: string, value: unknown): string | null {
	if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/u.test(name) || typeof value !== "string") {
		return null;
	}

	const text = printable(value.replace(/\r?\n[ \t]*/gu, " "), 4000);

	if (!text) {
		return null;
	}

	return `${name}: ${text.replace(/; /gu, ";\r\n\t")}`;
}

function addedHeaders(source: Record<string, unknown> | undefined): string[] {
	const lines: string[] = [];

	for (const [name, entry] of Object.entries(source ?? {})) {
		for (const item of Array.isArray(entry) ? entry : [entry]) {
			const value = typeof item === "string" ? item : (item as RspamdHeader | null)?.value;
			const line = headerLine(name, value);

			if (line && lines.length < 32) {
				lines.push(line);
			}
		}
	}

	return lines;
}

function finite(value: unknown): number | null {
	const number = Number(value);
	return value !== undefined && value !== null && Number.isFinite(number) ? number : null;
}

export function spamScan(response: RspamdResponse): SpamScan {
	const symbols: SpamSymbol[] = [];

	for (const [name, entry] of Object.entries(response.symbols ?? {}).slice(0, 500)) {
		if (!/^[A-Z0-9_]{1,64}$/u.test(name) || typeof entry !== "object" || entry === null) {
			continue;
		}

		symbols.push({
			name,
			score: finite(entry.score) ?? 0,
			options: Array.isArray(entry.options)
				? entry.options
						.filter((option): option is string => typeof option === "string")
						.slice(0, 20)
						.map((option) => printable(option, 255))
				: [],
		});
	}

	return {
		action: typeof response.action === "string" ? response.action : "no action",
		score: finite(response.score),
		requiredScore: finite(response.required_score),
		symbols,
	};
}

export type VirusFinding = { kind: "virus"; name: string } | { kind: "unscannable"; reason: string } | { kind: "scanner-failed" } | null;

const UNSCANNABLE = /^(?:Heuristics\.(?:Limits\.Exceeded|Encrypted|Structured)|Limits Exceeded|File is encrypted)/iu;

export function virusFinding(symbols: SpamSymbol[]): VirusFinding {
	const virus = symbols.find((symbol) => symbol.name === "CLAM_VIRUS");
	const names = virus?.options ?? [];

	if (virus && (names.length === 0 || names.some((name) => !UNSCANNABLE.test(name)))) {
		return { kind: "virus", name: names.find((name) => !UNSCANNABLE.test(name)) ?? "unknown malware" };
	}

	const failed = symbols.find((symbol) => symbol.name === "CLAM_VIRUS_FAIL");
	const reasons = [...names, ...(failed?.options ?? []), ...(symbols.find((symbol) => symbol.name === "CLAM_VIRUS_ENCRYPTED") ? ["File is encrypted"] : [])];
	const unscannable = reasons.find((reason) => UNSCANNABLE.test(reason));

	if (unscannable) {
		return { kind: "unscannable", reason: unscannable };
	}

	return failed ? { kind: "scanner-failed" } : null;
}

export class RspamdMailFilter implements MailFilter {
	readonly #options: RspamdMailFilterOptions;
	readonly #endpoint: URL;

	constructor(options: RspamdMailFilterOptions) {
		this.#options = options;
		this.#endpoint = new URL("/checkv2", options.url);

		if (this.#endpoint.protocol !== "http:" && this.#endpoint.protocol !== "https:") {
			throw new TypeError("rspamd URL must use http or https");
		}
	}

	async check(envelope: InboundEnvelope, raw: Uint8Array, queueId: string): Promise<MailFilterVerdict> {
		let response: RspamdResponse;

		try {
			response = await this.#scan(envelope, raw, queueId);
		} catch (error) {
			console.error("rspamd scan failed", error instanceof Error ? error.message : error);
			return this.#unavailable();
		}

		const scan = spamScan(response);
		const action = scan.action;
		const detail = typeof response.messages?.smtp_message === "string" ? printable(response.messages.smtp_message, 200) : "";
		const virus = virusFinding(scan.symbols);

		if (virus?.kind === "virus") {
			return { action: "reject", junk: false, headers: [], message: `Message contains malware (${virus.name.slice(0, 120)})`, scan };
		}

		if (virus?.kind === "scanner-failed") {
			console.error("Virus scan failed");
			return this.#unavailable("X-Virus-Status: Unknown, the message was not scanned");
		}

		if (action === "reject") {
			return {
				action: "reject",
				junk: false,
				headers: [],
				message: detail || "Message rejected as spam",
				scan,
			};
		}

		if (action === "soft reject" || action === "greylist") {
			return {
				action: "tempfail",
				junk: false,
				headers: [],
				message: detail || "Try again later",
				scan,
			};
		}

		const junk = action === "add header" || action === "rewrite subject" || virus?.kind === "unscannable";
		const headers = addedHeaders(response.milter?.add_headers);

		if (virus?.kind === "unscannable") {
			headers.push(`X-Virus-Status: Unscanned, ${virus.reason.slice(0, 120)}`);
		}

		if (!headers.some((line) => /^x-spam-status:/iu.test(line))) {
			const score = Number(response.score);
			const required = Number(response.required_score);
			headers.push(
				`X-Spam-Status: ${junk ? "Yes" : "No"}` +
					(Number.isFinite(score) ? `, score=${score.toFixed(2)}` : "") +
					(Number.isFinite(required) ? ` required=${required.toFixed(2)}` : ""),
			);
		}

		return { action: "accept", junk, headers, message: "", scan };
	}

	#unavailable(header = "X-Spam-Status: Unknown, the message was not scanned"): MailFilterVerdict {
		return this.#options.onError === "accept"
			? { action: "accept", junk: false, headers: [header], message: "" }
			: { action: "tempfail", junk: false, headers: [], message: "Message filtering is temporarily unavailable" };
	}

	#scan(envelope: InboundEnvelope, raw: Uint8Array, queueId: string): Promise<RspamdResponse> {
		return new Promise((resolve, reject) => {
			const send = this.#endpoint.protocol === "https:" ? secureRequest : request;
			const outgoing = send(
				this.#endpoint,
				{
					method: "POST",
					timeout: this.#options.timeoutMs ?? 15_000,
					headers: {
						"Content-Length": raw.byteLength,
						"Content-Type": "message/rfc822",
						From: envelope.sender,
						Rcpt: envelope.recipients,
						IP: clientAddress(envelope.remoteAddress),
						Helo: printable(envelope.helo, 255),
						"Queue-Id": queueId,
						"MTA-Name": this.#options.serverName,
						...(envelope.secure && { "TLS-Version": "TLS" }),
						...(this.#options.password && { Password: this.#options.password }),
					},
				},
				(incoming) => {
					const chunks: Buffer[] = [];
					let size = 0;
					incoming.on("data", (chunk: Buffer) => {
						size += chunk.length;

						if (size > MAX_RESPONSE_BYTES) {
							outgoing.destroy(new Error("rspamd response is too large"));
							return;
						}

						chunks.push(chunk);
					});
					incoming.on("error", reject);
					incoming.on("end", () => {
						if (incoming.statusCode !== 200) {
							reject(new Error(`rspamd responded with status ${incoming.statusCode}`));
							return;
						}

						try {
							const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;

							if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
								throw new TypeError("rspamd response is not an object");
							}

							resolve(parsed as RspamdResponse);
						} catch (error) {
							reject(error);
						}
					});
				},
			);
			outgoing.on("timeout", () => {
				outgoing.destroy(new Error("rspamd did not respond in time"));
			});
			outgoing.on("error", reject);
			outgoing.end(Buffer.from(raw));
		});
	}
}
