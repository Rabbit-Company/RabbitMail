import { describe, expect, test } from "bun:test";
import {
	authenticationFrom,
	dkimFrom,
	formatDelay,
	messageDetails,
	parseHeaderBlock,
	parseReceived,
	privateAddress,
	routeFrom,
} from "../src/message-details.ts";
import { demoPeople, demoRaw } from "../src/demo-seed.ts";

const raw = [
	"Return-Path: <bounces@news.example.com>",
	"Received: from mx.example.org (mx.example.org [192.0.2.10])",
	"\tby mail.rabbit.si with ESMTPS id ABC123",
	"\t(version=TLS1.3 cipher=TLS_AES_256_GCM_SHA384)",
	"\tfor <ziga@rabbit.si>; Thu, 17 Dec 2026 10:00:30 +0000",
	"Received: from [10.1.2.3] (unknown [10.1.2.3])",
	"\tby relay.example.com with ESMTP id XYZ;",
	"\tThu, 17 Dec 2026 10:00:40 +0000",
	"Received: from laptop (laptop.example.com [198.51.100.7])",
	"\tby smtp.example.com (Postfix) with ESMTPSA id 1;",
	"\tThu, 17 Dec 2026 10:00:00 +0000",
	"Authentication-Results: mail.rabbit.si;",
	"\tspf=pass (sender is authorized) smtp.mailfrom=news.example.com;",
	"\tdkim=pass header.d=example.com header.s=s1;",
	"\tdmarc=fail (p=reject) header.from=example.com",
	"DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=s1;",
	"\th=from:to:subject; bh=abc=; b=def=",
	"X-Spam-Status: No, score=1.20 required=6.00",
	"From: News <news@example.com>",
	"To: ziga@rabbit.si",
	"Subject: =?utf-8?q?Hello?=",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="outer"',
	"",
	"--outer",
	'Content-Type: multipart/alternative; boundary="inner"',
	"",
	"--inner",
	"Content-Type: text/plain; charset=utf-8",
	"Content-Transfer-Encoding: quoted-printable",
	"",
	"Hello",
	"--inner",
	"Content-Type: text/html; charset=utf-8",
	"",
	"<p>Hello</p>",
	"--inner--",
	"--outer",
	'Content-Type: application/pdf; name="report.pdf"',
	'Content-Disposition: attachment; filename="report.pdf"',
	"Content-Transfer-Encoding: base64",
	"",
	"JVBERi0xLjQK",
	"--outer--",
	"",
].join("\r\n");

describe("message details", () => {
	test("unfolds headers in their original order", () => {
		const headers = parseHeaderBlock("A: one\r\n two\r\nB: three\r\nnot a header\r\nA: four");

		expect(headers).toEqual([
			{ name: "A", value: "one two" },
			{ name: "B", value: "three" },
			{ name: "A", value: "four" },
		]);
	});

	test("reads a received header", () => {
		const hop = parseReceived(
			"from mx.example.org (mx.example.org [192.0.2.10]) by mail.rabbit.si with ESMTPS id ABC123 (version=TLS1.3 cipher=TLS_AES_256_GCM_SHA384) for <ziga@rabbit.si>; Thu, 17 Dec 2026 10:00:30 +0000",
		);

		expect(hop).toMatchObject({
			from: "mx.example.org",
			address: "192.0.2.10",
			by: "mail.rabbit.si",
			protocol: "ESMTPS",
			id: "ABC123",
			recipient: "ziga@rabbit.si",
			tls: "version=TLS1.3 cipher=TLS_AES_256_GCM_SHA384",
		});
		expect(hop.time).toBe(Date.parse("2026-12-17T10:00:30Z"));
	});

	test("orders the route from the first server and flags odd hops", () => {
		const route = routeFrom(parseHeaderBlock(new TextDecoder().decode(new TextEncoder().encode(raw)).split("\r\n\r\n")[0]!));

		expect(route.map((hop) => hop.by)).toEqual(["smtp.example.com", "relay.example.com", "mail.rabbit.si"]);
		expect(route[0]!.delay).toBeNull();
		expect(route[1]!.delay).toBe(40_000);
		expect(route[1]!.warnings).toEqual(["Private network address", "No encryption reported for this hop"]);
		expect(route[2]!.delay).toBe(-10_000);
		expect(route[2]!.warnings).toEqual([]);
	});

	test("warns when a hop goes back in time by more than a minute", () => {
		const route = routeFrom([
			{ name: "Received", value: "from b by c with ESMTPS (TLS1.3); Thu, 17 Dec 2026 09:00:00 +0000" },
			{ name: "Received", value: "from a by b with ESMTPS (TLS1.3); Thu, 17 Dec 2026 10:00:00 +0000" },
		]);

		expect(route[1]!.warnings[0]).toContain("earlier than the previous hop");
	});

	test("reads authentication results and DKIM signatures", () => {
		const headers = parseHeaderBlock(raw.split("\r\n\r\n")[0]!);

		expect(authenticationFrom(headers)).toEqual([
			{ server: "mail.rabbit.si", method: "spf", result: "pass", properties: ["smtp.mailfrom=news.example.com"], comment: "sender is authorized" },
			{ server: "mail.rabbit.si", method: "dkim", result: "pass", properties: ["header.d=example.com", "header.s=s1"], comment: "" },
			{ server: "mail.rabbit.si", method: "dmarc", result: "fail", properties: ["header.from=example.com"], comment: "p=reject" },
		]);
		expect(dkimFrom(headers)).toEqual([{ domain: "example.com", selector: "s1", algorithm: "rsa-sha256", headers: ["from", "to", "subject"] }]);
	});

	test("lists the MIME structure, spam headers and source", () => {
		const bytes = new TextEncoder().encode(raw);
		const details = messageDetails(bytes);

		expect(details.parts.map((part) => [part.depth, part.type, part.filename])).toEqual([
			[0, "multipart/mixed", ""],
			[1, "multipart/alternative", ""],
			[2, "text/plain", ""],
			[2, "text/html", ""],
			[1, "application/pdf", "report.pdf"],
		]);
		expect(details.parts[2]).toMatchObject({ charset: "utf-8", encoding: "quoted-printable", size: 5 });
		expect(details.parts[4]).toMatchObject({ disposition: "attachment", encoding: "base64" });
		expect(details.spam).toEqual([{ name: "X-Spam-Status", value: "No, score=1.20 required=6.00" }]);
		expect(details.size).toBe(bytes.length);
		expect(details.source).toBe(raw);
		expect(details.sourceTruncated).toBe(false);
	});

	test("stops at the part limit and truncates large sources", () => {
		const parts = Array.from({ length: 400 }, (_, index) => `--b\r\nContent-Type: text/plain\r\n\r\npart ${index}`).join("\r\n");
		const big = new TextEncoder().encode(`Content-Type: multipart/mixed; boundary=b\r\n\r\n${parts}\r\n--b--\r\n${"x".repeat(3 * 1024 * 1024)}`);
		const details = messageDetails(big);

		expect(details.partsTruncated).toBe(true);
		expect(details.parts.length).toBe(300);
		expect(details.sourceTruncated).toBe(true);
		expect(details.source.length).toBe(2 * 1024 * 1024);
	});

	test("recognizes private addresses", () => {
		for (const address of ["10.0.0.1", "172.20.1.1", "192.168.1.1", "127.0.0.1", "100.64.0.1", "fd00::1", "fe80::1", "::1"]) {
			expect(privateAddress(address)).toBe(true);
		}

		for (const address of ["8.8.8.8", "172.32.0.1", "2001:db8::1"]) {
			expect(privateAddress(address)).toBe(false);
		}
	});

	test("formats delays", () => {
		expect(formatDelay(4_000)).toBe("+4 s");
		expect(formatDelay(-75_000)).toBe("-1 min 15 s");
		expect(formatDelay(3_780_000)).toBe("+1 h 3 min");
	});

	test("builds readable demo sources", () => {
		const people = demoPeople();
		const ids = new Map(people.flatMap((person) => person.seeds.map((seed) => [seed.key, `<${seed.key}@${person.email.split("@")[1]}>`] as const)));
		for (const person of people) {
			for (const seed of person.seeds) {
				const details = messageDetails(new TextEncoder().encode(demoRaw(seed, person.email, new Date(), (key) => ids.get(key) ?? `<${key}@demo.example>`)));
				const incoming = seed.analysis !== undefined;

				expect(details.parts.length).toBeGreaterThan(0);
				expect(details.route.length > 0).toBe(incoming);
				if (incoming) expect(details.authentication.find((result) => result.method === "dmarc")?.result).toBe(seed.analysis?.auth.dmarc);
			}
		}
	});
});
