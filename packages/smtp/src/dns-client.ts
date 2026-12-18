import { createSocket } from "node:dgram";
import { isIP, Socket } from "node:net";

export const DNS_TYPE = { A: 1, CNAME: 5, MX: 15, AAAA: 28, TLSA: 52 } as const;
export const DNS_RCODE = { NOERROR: 0, SERVFAIL: 2, NXDOMAIN: 3 } as const;

export interface DnsRecord {
	name: string;
	type: number;
	ttl: number;
	data: Uint8Array;
	offset: number;
}

export interface DnsResponse {
	rcode: number;
	authenticated: boolean;
	truncated: boolean;
	answers: DnsRecord[];
	message: Uint8Array;
}

export interface DnsServer {
	host: string;
	port: number;
}

export class DnsQueryError extends Error {}

export function parseDnsServer(value: string): DnsServer {
	const bracketed = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/iu.exec(value.trim());
	const plain = /^([^:\s]+)(?::(\d{1,5}))?$/u.exec(value.trim());
	const match = bracketed ?? (isIP(value.trim()) === 6 ? [value, value.trim(), undefined] : plain);

	if (!match?.[1]) {
		throw new DnsQueryError(`DNS server ${value} is invalid`);
	}

	const port = match[2] ? Number(match[2]) : 53;

	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new DnsQueryError(`DNS server ${value} has an invalid port`);
	}

	return { host: match[1], port };
}

function encodeName(name: string): number[] {
	const output: number[] = [];

	for (const label of name.replace(/\.$/u, "").split(".")) {
		if (!label) {
			continue;
		}

		const bytes = new TextEncoder().encode(label);

		if (bytes.length > 63) {
			throw new DnsQueryError("A DNS label is too long");
		}

		output.push(bytes.length, ...bytes);
	}

	output.push(0);

	if (output.length > 255) {
		throw new DnsQueryError("A DNS name is too long");
	}

	return output;
}

export function encodeDnsQuery(id: number, name: string, type: number): Uint8Array {
	const header = [id >> 8, id & 0xff, 0x01, 0x20, 0, 1, 0, 0, 0, 0, 0, 1];
	const question = [...encodeName(name), type >> 8, type & 0xff, 0, 1];
	const opt = [0, 0, 41, 0x04, 0xd0, 0, 0, 0x80, 0, 0, 0];
	return Uint8Array.from([...header, ...question, ...opt]);
}

export function readDnsName(message: Uint8Array, start: number): { name: string; next: number } {
	const labels: string[] = [];
	let offset = start;
	let next = -1;
	let jumps = 0;

	for (;;) {
		const length = message[offset];

		if (length === undefined) {
			throw new DnsQueryError("A DNS name is cut off");
		}

		if ((length & 0xc0) === 0xc0) {
			const low = message[offset + 1];

			if (low === undefined || ++jumps > 20) {
				throw new DnsQueryError("A DNS name pointer is invalid");
			}

			if (next < 0) {
				next = offset + 2;
			}

			offset = ((length & 0x3f) << 8) | low;
			continue;
		}

		if (length === 0) {
			return { name: labels.join(".").toLowerCase(), next: next < 0 ? offset + 1 : next };
		}

		if (length > 63 || offset + 1 + length > message.length) {
			throw new DnsQueryError("A DNS label is invalid");
		}

		labels.push(new TextDecoder().decode(message.subarray(offset + 1, offset + 1 + length)));
		offset += 1 + length;
	}
}

export function decodeDnsResponse(message: Uint8Array, id: number, name: string, type: number): DnsResponse {
	if (message.length < 12) {
		throw new DnsQueryError("The DNS answer is too short");
	}

	const view = new DataView(message.buffer, message.byteOffset, message.byteLength);

	if (view.getUint16(0) !== id || (view.getUint16(2) & 0x8000) === 0) {
		throw new DnsQueryError("The DNS answer does not match the question");
	}

	const flags = view.getUint16(2);
	const questions = view.getUint16(4);
	const answers = view.getUint16(6);
	let offset = 12;

	for (let index = 0; index < questions; index += 1) {
		const question = readDnsName(message, offset);

		if (index === 0 && (question.name !== name.replace(/\.$/u, "").toLowerCase() || view.getUint16(question.next) !== type)) {
			throw new DnsQueryError("The DNS answer is for another question");
		}

		offset = question.next + 4;
	}

	const records: DnsRecord[] = [];

	for (let index = 0; index < answers; index += 1) {
		const owner = readDnsName(message, offset);

		if (owner.next + 10 > message.length) {
			throw new DnsQueryError("A DNS record is cut off");
		}

		const recordType = view.getUint16(owner.next);
		const ttl = view.getUint32(owner.next + 4);
		const length = view.getUint16(owner.next + 8);
		const dataStart = owner.next + 10;

		if (dataStart + length > message.length) {
			throw new DnsQueryError("A DNS record is cut off");
		}

		records.push({ name: owner.name, type: recordType, ttl, data: message.subarray(dataStart, dataStart + length), offset: dataStart });
		offset = dataStart + length;
	}

	return { rcode: flags & 0x0f, authenticated: (flags & 0x0020) !== 0, truncated: (flags & 0x0200) !== 0, answers: records, message };
}

function exchangeUdp(server: DnsServer, query: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const socket = createSocket(isIP(server.host) === 6 ? "udp6" : "udp4");
		const timer = setTimeout(() => finish(new DnsQueryError("The DNS server did not answer in time")), timeoutMs);
		const finish = (error: Error | null, message?: Uint8Array) => {
			clearTimeout(timer);
			socket.close();

			if (error) {
				reject(error);
			} else {
				resolve(message!);
			}
		};
		socket.on("error", (error) => finish(error));
		socket.on("message", (message, remote) => {
			if (remote.port === server.port && message.length >= 2 && message[0] === query[0] && message[1] === query[1]) {
				finish(null, Uint8Array.from(message));
			}
		});
		socket.send(query, server.port, server.host, (error) => {
			if (error) {
				finish(error);
			}
		});
	});
}

function exchangeTcp(server: DnsServer, query: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const socket = new Socket();
		let buffer = Buffer.alloc(0);
		const timer = setTimeout(() => finish(new DnsQueryError("The DNS server did not answer in time")), timeoutMs);
		const finish = (error: Error | null, message?: Uint8Array) => {
			clearTimeout(timer);
			socket.destroy();

			if (error) {
				reject(error);
			} else {
				resolve(message!);
			}
		};
		socket.on("error", (error) => finish(error));
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);

			if (buffer.length > 70_000) {
				finish(new DnsQueryError("The DNS answer is too large"));
			} else if (buffer.length >= 2 && buffer.length >= 2 + buffer.readUInt16BE(0)) {
				finish(null, Uint8Array.from(buffer.subarray(2, 2 + buffer.readUInt16BE(0))));
			}
		});
		socket.on("close", () => finish(new DnsQueryError("The DNS server closed the connection")));
		socket.connect(server.port, server.host, () => {
			const framed = Buffer.alloc(query.length + 2);
			framed.writeUInt16BE(query.length, 0);
			framed.set(query, 2);
			socket.write(framed);
		});
	});
}

export class DnsClient {
	readonly #server: DnsServer;
	readonly #timeoutMs: number;

	constructor(server: DnsServer, timeoutMs = 5000) {
		this.#server = server;
		this.#timeoutMs = timeoutMs;
	}

	get server(): DnsServer {
		return this.#server;
	}

	async query(name: string, type: number): Promise<DnsResponse> {
		const id = crypto.getRandomValues(new Uint16Array(1))[0]!;
		const query = encodeDnsQuery(id, name, type);
		let response = decodeDnsResponse(await exchangeUdp(this.#server, query, this.#timeoutMs), id, name, type);

		if (response.truncated) {
			response = decodeDnsResponse(await exchangeTcp(this.#server, query, this.#timeoutMs), id, name, type);
		}

		return response;
	}
}
