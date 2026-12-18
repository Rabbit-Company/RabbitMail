import { connect } from "node:tls";
import { resolveAllowedMailHost } from "./mail-host.ts";

export interface HttpsGetOptions {
	allowPrivateHosts: boolean;
	timeoutMs: number;
	maxBytes: number;
	accept: string;
	ca?: string[];
	address?: string;
	port?: number;
}

export interface HttpsResponse {
	status: number;
	headers: Map<string, string>;
	body: Uint8Array;
}

export class HttpsGetError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HttpsGetError";
	}
}

function decodeChunked(body: Uint8Array): Uint8Array {
	const parts: Uint8Array[] = [];
	const text = new TextDecoder("latin1");
	let offset = 0;

	for (;;) {
		const lineEnd = body.indexOf(0x0a, offset);

		if (lineEnd < 0) {
			throw new HttpsGetError("The response is malformed");
		}

		const size = Number.parseInt(text.decode(body.subarray(offset, lineEnd)).split(";")[0]!.trim(), 16);

		if (!Number.isSafeInteger(size) || size < 0) {
			throw new HttpsGetError("The response is malformed");
		}

		if (size === 0) {
			break;
		}

		parts.push(body.subarray(lineEnd + 1, lineEnd + 1 + size));
		offset = lineEnd + 1 + size + 2;
	}

	const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let position = 0;

	for (const part of parts) {
		result.set(part, position);
		position += part.length;
	}

	return result;
}

export async function httpsGet(target: string | URL, options: HttpsGetOptions): Promise<HttpsResponse> {
	const url = new URL(target);

	if (url.protocol !== "https:" || url.username || url.password) {
		throw new HttpsGetError("Only plain https addresses can be fetched");
	}

	const hostname = url.hostname.replace(/^\[|\]$/gu, "");
	const address = options.address ?? (await resolveAllowedMailHost(hostname, options.allowPrivateHosts)).address;
	const path = `${url.pathname}${url.search}`;
	const maxResponse = options.maxBytes + 16 * 1024;

	const response = await new Promise<Uint8Array>((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		let received = 0;
		const socket = connect({
			host: address,
			port: options.port ?? (url.port ? Number(url.port) : 443),
			servername: hostname,
			rejectUnauthorized: true,
			...(options.ca && { ca: options.ca }),
			ALPNProtocols: ["http/1.1"],
		});
		const timer = setTimeout(() => socket.destroy(new HttpsGetError(`${hostname} did not answer in time`)), options.timeoutMs);
		socket.once("secureConnect", () => {
			socket.write(`GET ${path} HTTP/1.0\r\nHost: ${url.host}\r\nUser-Agent: RabbitMail\r\nAccept: ${options.accept}\r\nConnection: close\r\n\r\n`);
		});
		socket.on("data", (chunk: Buffer) => {
			received += chunk.length;

			if (received > maxResponse) {
				socket.destroy(new HttpsGetError(`The response of ${hostname} is too large`));
				return;
			}

			chunks.push(Uint8Array.from(chunk));
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		socket.once("close", () => {
			clearTimeout(timer);
			const result = new Uint8Array(received);
			let offset = 0;

			for (const chunk of chunks) {
				result.set(chunk, offset);
				offset += chunk.length;
			}

			resolve(result);
		});
	});

	const separator = response.findIndex(
		(byte, index) => byte === 0x0d && response[index + 1] === 0x0a && response[index + 2] === 0x0d && response[index + 3] === 0x0a,
	);

	if (separator < 0) {
		throw new HttpsGetError(`The response of ${hostname} is malformed`);
	}

	const [statusLine, ...headerLines] = new TextDecoder("latin1").decode(response.subarray(0, separator)).split("\r\n");
	const status = /^HTTP\/1\.[01] (\d{3})(?: |$)/u.exec(statusLine ?? "");

	if (!status) {
		throw new HttpsGetError(`The response of ${hostname} has no status`);
	}

	const headers = new Map(
		headerLines.map((line) => {
			const colon = line.indexOf(":");
			return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()] as const;
		}),
	);
	let body = response.subarray(separator + 4);

	if ((headers.get("transfer-encoding") ?? "").toLowerCase().includes("chunked")) {
		body = decodeChunked(body);
	}

	if (body.length > options.maxBytes) {
		throw new HttpsGetError(`The response of ${hostname} is too large`);
	}

	return { status: Number(status[1]), headers, body };
}
