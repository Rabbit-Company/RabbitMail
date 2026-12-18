import { afterEach, describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { join } from "node:path";
import {
	daneMatches,
	DaneResolver,
	decodeDnsResponse,
	DnsClient,
	encodeDnsQuery,
	parseDnsServer,
	SmtpOutboundTransport,
	startSmtpListener,
	type DaneLookup,
	type DaneState,
	type TlsaRecord,
} from "@rabbitmail/smtp";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "fixtures", name)).text();

function name(value: string): number[] {
	return [...value.split(".").flatMap((label) => [label.length, ...new TextEncoder().encode(label)]), 0];
}

function answer(id: number, question: string, type: number, records: number[][], flags = 0x81a0, rcode = 0): Uint8Array {
	const header = [id >> 8, id & 0xff, flags >> 8, (flags & 0xf0) | rcode, 0, 1, 0, records.length, 0, 0, 0, 0];
	return Uint8Array.from([...header, ...name(question), type >> 8, type & 0xff, 0, 1, ...records.flat()]);
}

function record(type: number, data: number[]): number[] {
	return [0xc0, 12, type >> 8, type & 0xff, 0, 1, 0, 0, 1, 0, data.length >> 8, data.length & 0xff, ...data];
}

function spkiHash(pem: string): number[] {
	return [
		...createHash("sha256")
			.update(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" }))
			.digest(),
	];
}

describe("DNS messages", () => {
	test("asks for DNSSEC and reads authenticated answers with compressed names", () => {
		const query = encodeDnsQuery(0x1234, "example.org", 15);
		expect([...query.subarray(0, 4)]).toEqual([0x12, 0x34, 0x01, 0x20]);
		expect([...query.subarray(-11)]).toEqual([0, 0, 41, 0x04, 0xd0, 0, 0, 0x80, 0, 0, 0]);

		const message = answer(0x1234, "example.org", 15, [record(15, [0, 10, 2, 109, 120, 0xc0, 12])]);
		const response = decodeDnsResponse(message, 0x1234, "Example.org.", 15);

		expect(response).toMatchObject({ rcode: 0, authenticated: true, truncated: false });
		expect(response.answers[0]!.type).toBe(15);
		expect(() => decodeDnsResponse(message, 0x9999, "example.org", 15)).toThrow("does not match");
		expect(() => decodeDnsResponse(message, 0x1234, "other.org", 15)).toThrow("another question");
		expect(parseDnsServer("unbound")).toEqual({ host: "unbound", port: 53 });
		expect(parseDnsServer("172.30.25.53:5353")).toEqual({ host: "172.30.25.53", port: 5353 });
		expect(parseDnsServer("[::1]:53")).toEqual({ host: "::1", port: 53 });
	});

	describe("client", () => {
		const closers: Array<() => void> = [];

		afterEach(() => {
			closers.splice(0).forEach((close) => close());
		});

		test("retries over TCP when the UDP answer is truncated", async () => {
			const tlsa = [3, 1, 1, ...Array.from({ length: 32 }, (_, index) => index)];
			const respond = (query: Buffer, truncated: boolean) => {
				const id = query.readUInt16BE(0);
				return answer(id, "_25._tcp.mx.example.org", 52, truncated ? [] : [record(52, tlsa)], truncated ? 0x83a0 : 0x81a0);
			};
			const tcp = createServer((socket) => {
				socket.on("data", (chunk: Buffer) => {
					const body = respond(chunk.subarray(2), false);
					const framed = Buffer.alloc(body.length + 2);
					framed.writeUInt16BE(body.length, 0);
					framed.set(body, 2);
					socket.end(framed);
				});
			});
			await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
			const port = (tcp.address() as { port: number }).port;
			const udp = createSocket("udp4");
			udp.on("message", (message, remote) => udp.send(respond(message, true), remote.port, remote.address));
			await new Promise<void>((resolve) => udp.bind(port, "127.0.0.1", resolve));
			closers.push(
				() => tcp.close(),
				() => udp.close(),
			);

			const state = await new DaneResolver(new DnsClient({ host: "127.0.0.1", port })).state("mx.example.org");

			expect(state.kind).toBe("required");
			expect(state.kind === "required" && [...state.records[0]!.data]).toEqual(tlsa.slice(3));
		});
	});
});

describe("DANE certificate matching", () => {
	test("pins the server key or the issuing authority", async () => {
		const selfSigned = await fixture("smtp-test-cert.pem");
		const leaf = await fixture("dane-leaf-cert.pem");
		const authority = await fixture("dane-ca-cert.pem");
		const own = [new X509Certificate(selfSigned)];
		const chain = [new X509Certificate(leaf), new X509Certificate(authority)];
		const pin = (usage: number, pem: string, selector = 1, matchingType = 1): TlsaRecord => ({
			usage,
			selector,
			matchingType,
			data: Uint8Array.from(
				matchingType === 0 ? new X509Certificate(pem).raw : selector === 0 ? createHash("sha256").update(new X509Certificate(pem).raw).digest() : spkiHash(pem),
			),
		});

		expect(daneMatches(own, [pin(3, selfSigned)], ["anything.example"])).toBe(true);
		expect(daneMatches(own, [pin(3, selfSigned, 0, 0)], [])).toBe(true);
		expect(daneMatches(own, [pin(3, selfSigned, 0)], [])).toBe(true);
		expect(daneMatches(own, [pin(3, leaf)], [])).toBe(false);
		expect(daneMatches(chain, [pin(2, authority)], ["mx.dane.example"])).toBe(true);
		expect(daneMatches(chain, [pin(2, authority)], ["other.example"])).toBe(false);
		expect(daneMatches([chain[0]!], [pin(2, authority)], ["mx.dane.example"])).toBe(false);
		expect(daneMatches([chain[0]!, own[0]!], [pin(2, selfSigned)], ["mx.dane.example"])).toBe(false);
		expect(daneMatches(chain, [pin(2, leaf)], ["mx.dane.example"])).toBe(false);
	});
});

class Mailbox implements InboundMailDelivery {
	envelopes: InboundEnvelope[] = [];

	async acceptsRecipient(): Promise<boolean> {
		return true;
	}

	async deliver(envelope: InboundEnvelope): Promise<InboundDeliveryResult> {
		this.envelopes.push({ ...envelope });
		return { id: "stored", recipients: envelope.recipients.map((email) => ({ email, delivered: true })) };
	}
}

describe("delivery with DANE", () => {
	const stops: Array<() => void> = [];
	const message = new TextEncoder().encode("Subject: DANE\r\n\r\nhello\r\n");

	afterEach(() => {
		stops.splice(0).forEach((stop) => stop());
	});

	async function server(material: "self" | "chain" | "none") {
		const mailbox = new Mailbox();
		const tls =
			material === "self"
				? { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") }
				: material === "chain"
					? { cert: (await fixture("dane-leaf-cert.pem")) + (await fixture("dane-ca-cert.pem")), key: await fixture("dane-leaf-key.pem") }
					: undefined;
		const listener = startSmtpListener(new LocalInbound(mailbox), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mx.remote.example",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			...(tls && { tls: () => tls }),
		});
		stops.push(() => listener.stop(true));
		return { mailbox, port: listener.port };
	}

	function transport(port: number, dane: { secure?: boolean; states: Record<string, DaneState> }) {
		const lookup: DaneLookup = {
			exchanges: async () => ({ secure: dane.secure ?? true, exchanges: Object.keys(dane.states) }),
			state: async (host) => dane.states[host] ?? { kind: "none" },
		};
		return new SmtpOutboundTransport({
			heloName: "mail.example.com",
			port,
			allowPrivateHosts: true,
			connectionTimeoutMs: 3000,
			socketTimeoutMs: 3000,
			mtaSts: false,
			resolveHost: async (host) => ({ address: "127.0.0.1", servername: host }),
			dane: lookup,
		});
	}

	const pinned = async (pem: string, usage = 3): Promise<DaneState> => ({
		kind: "required",
		records: [{ usage, selector: 1, matchingType: 1, data: Uint8Array.from(spkiHash(await fixture(pem))) }],
	});

	test("delivers when the certificate matches the TLSA record", async () => {
		const self = await server("self");
		const chained = await server("chain");

		expect(
			await transport(self.port, { states: { "mx.remote.example": await pinned("smtp-test-cert.pem") } }).deliver(
				"a@example.com",
				"remote.example",
				["b@remote.example"],
				message,
			),
		).toEqual([{ recipient: "b@remote.example", status: "delivered", detail: "Accepted over TLS verified with DANE" }]);
		expect(
			await transport(chained.port, { states: { "mx.dane.example": await pinned("dane-ca-cert.pem", 2) } }).deliver(
				"a@example.com",
				"remote.example",
				["b@remote.example"],
				message,
			),
		).toMatchObject([{ status: "delivered" }]);
		expect(self.mailbox.envelopes[0]).toMatchObject({ secure: true });
		expect(chained.mailbox.envelopes).toHaveLength(1);
	});

	test("never sends when the certificate or TLS is wrong, and never falls back to plain text", async () => {
		const self = await server("self");
		const plain = await server("none");
		const wrong = await pinned("dane-leaf-cert.pem");

		const mismatch = await transport(self.port, { states: { "mx.remote.example": wrong } }).deliver(
			"a@example.com",
			"remote.example",
			["b@remote.example"],
			message,
		);
		expect(mismatch[0]).toMatchObject({ status: "retry" });
		expect(mismatch[0]!.detail).toContain("TLSA");
		expect(self.mailbox.envelopes).toHaveLength(0);

		const noTls = await transport(plain.port, { states: { "mx.remote.example": { kind: "tls-only" } } }).deliver(
			"a@example.com",
			"remote.example",
			["b@remote.example"],
			message,
		);
		expect(noTls[0]).toMatchObject({ status: "retry" });
		expect(plain.mailbox.envelopes).toHaveLength(0);

		const broken = await transport(plain.port, { states: { "mx.remote.example": { kind: "unavailable", reason: "the DANE lookup failed" } } }).deliver(
			"a@example.com",
			"remote.example",
			["b@remote.example"],
			message,
		);
		expect(broken[0]).toMatchObject({ status: "retry", detail: "mx.remote.example: the DANE lookup failed" });
	});

	test("keeps opportunistic TLS when the domain has no DNSSEC or no TLSA record", async () => {
		const plain = await server("none");

		expect(
			await transport(plain.port, { secure: false, states: { "mx.remote.example": await pinned("smtp-test-cert.pem") } }).deliver(
				"a@example.com",
				"remote.example",
				["b@remote.example"],
				message,
			),
		).toMatchObject([{ status: "delivered", detail: "Accepted" }]);
		expect(
			await transport(plain.port, { states: { "mx.remote.example": { kind: "none" } } }).deliver(
				"a@example.com",
				"remote.example",
				["b@remote.example"],
				message,
			),
		).toMatchObject([{ status: "delivered" }]);
		expect(plain.mailbox.envelopes).toHaveLength(2);
	});
});
