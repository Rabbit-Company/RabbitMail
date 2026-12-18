import { describe, expect, test } from "bun:test";
import { addressMatcher, parseProxyHeader } from "@rabbitmail/smtp";

const signature = [0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a];

function v2(command: number, family: number, payload: number[]): Buffer {
	return Buffer.from([...signature, 0x20 | command, family, payload.length >> 8, payload.length & 0xff, ...payload]);
}

describe("PROXY protocol", () => {
	test("reads version 1 headers and leaves the following bytes alone", () => {
		const buffer = Buffer.from("PROXY TCP4 203.0.113.9 10.0.0.1 51234 25\r\nEHLO client\r\n");

		expect(parseProxyHeader(buffer)).toEqual({ status: "ok", consumed: 42, address: "203.0.113.9" });
		expect(buffer.subarray(42).toString()).toBe("EHLO client\r\n");
		expect(parseProxyHeader(Buffer.from("PROXY TCP6 2001:DB8::9 2001:db8::1 51234 993\r\n"))).toMatchObject({ status: "ok", address: "2001:db8::9" });
		expect(parseProxyHeader(Buffer.from("PROXY UNKNOWN\r\n"))).toEqual({ status: "ok", consumed: 15, address: null });
		expect(parseProxyHeader(Buffer.from("PROXY UNKNOWN ffff::1 ffff::2 1 2\r\n")).status).toBe("ok");
	});

	test("reads version 2 headers including local commands and extra fields", () => {
		const tcp4 = v2(1, 0x11, [203, 0, 113, 9, 10, 0, 0, 1, 0xc8, 0x22, 0, 25, 0x04, 0, 1, 0]);
		const tcp6 = v2(
			1,
			0x21,
			[0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9, 0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0xc8, 0x22, 0x03, 0xe1],
		);

		expect(parseProxyHeader(Buffer.concat([tcp4, Buffer.from("rest")]))).toEqual({ status: "ok", consumed: tcp4.length, address: "203.0.113.9" });
		expect(parseProxyHeader(tcp6)).toEqual({
			status: "ok",
			consumed: tcp6.length,
			address: "2001:db8:0:0:0:0:0:9",
		});
		expect(parseProxyHeader(v2(0, 0x00, []))).toEqual({ status: "ok", consumed: 16, address: null });
	});

	test("waits for missing bytes and rejects anything malformed", () => {
		const tcp4 = v2(1, 0x11, [203, 0, 113, 9, 10, 0, 0, 1, 0xc8, 0x22, 0, 25]);

		for (let length = 0; length < tcp4.length; length += 1) {
			expect(parseProxyHeader(tcp4.subarray(0, length)).status).toBe("incomplete");
		}

		expect(parseProxyHeader(Buffer.from("PROX")).status).toBe("incomplete");
		expect(parseProxyHeader(Buffer.from("PROXY TCP4 203.0.113.9 10.0.0.1 51234")).status).toBe("incomplete");

		for (const text of [
			"EHLO client\r\n",
			"GET / HTTP/1.1\r\n",
			"PROXY TCP4 203.0.113.9 10.0.0.1 51234\r\n",
			"PROXY TCP4 2001:db8::9 10.0.0.1 51234 25\r\n",
			"PROXY TCP6 203.0.113.9 10.0.0.1 51234 25\r\n",
			"PROXY TCP4 203.0.113.999 10.0.0.1 51234 25\r\n",
			"PROXY TCP4 203.0.113.9 10.0.0.1 99999 25\r\n",
			"PROXY TCP4 203.0.113.9 10.0.0.1 51234 25 extra\r\n",
			"PROXY SCTP 203.0.113.9 10.0.0.1 51234 25\r\n",
			`PROXY TCP4 ${"1".repeat(120)}`,
		]) {
			expect(parseProxyHeader(Buffer.from(text)).status).toBe("invalid");
		}

		expect(parseProxyHeader(v2(1, 0x11, [203, 0, 113, 9])).status).toBe("invalid");
		expect(parseProxyHeader(v2(1, 0x12, [203, 0, 113, 9, 10, 0, 0, 1, 0, 1, 0, 2])).status).toBe("invalid");
		expect(parseProxyHeader(v2(3, 0x11, [203, 0, 113, 9, 10, 0, 0, 1, 0, 1, 0, 2])).status).toBe("invalid");
		expect(parseProxyHeader(Buffer.from([...signature, 0x10, 0x11, 0, 0])).status).toBe("invalid");
		expect(parseProxyHeader(Buffer.from([...signature, 0x21, 0x11, 0xff, 0xff])).status).toBe("invalid");
	});

	test("matches trusted proxy addresses and networks", () => {
		const trusted = addressMatcher(["10.0.0.5", "172.30.25.0/24", "2001:db8:1::/48", "::1"]);

		expect(trusted("10.0.0.5")).toBe(true);
		expect(trusted("::ffff:10.0.0.5")).toBe(true);
		expect(trusted("10.0.0.6")).toBe(false);
		expect(trusted("172.30.25.200")).toBe(true);
		expect(trusted("172.30.26.1")).toBe(false);
		expect(trusted("2001:db8:1:ffff::9")).toBe(true);
		expect(trusted("2001:db8:2::9")).toBe(false);
		expect(trusted("::1")).toBe(true);
		expect(trusted("0:0:0:0:0:0:0:1")).toBe(true);
		expect(trusted("not an address")).toBe(false);
		expect(addressMatcher([])("10.0.0.5")).toBe(false);
		expect(addressMatcher(["0.0.0.0/0"])("203.0.113.9")).toBe(true);
		expect(addressMatcher(["0.0.0.0/0"])("2001:db8::1")).toBe(false);
		expect(() => addressMatcher(["10.0.0.0/33"])).toThrow();
		expect(() => addressMatcher(["mail.example.com"])).toThrow();
	});
});
