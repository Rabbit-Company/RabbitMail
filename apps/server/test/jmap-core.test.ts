import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { isStream } from "../src/routes/streams.ts";
import { basic, createHarness, USING, type Harness } from "./jmap-harness.ts";

describe("JMAP sign-in and requests", () => {
	let harness: Harness;

	beforeEach(async () => {
		harness = await createHarness();
	});

	afterEach(async () => {
		await harness.close();
	});

	const post = (body: string, headers: Record<string, string> = { "Content-Type": "application/json" }) =>
		harness.fetch("/jmap/api", { method: "POST", headers, body });

	test("points clients from the well-known address to the session", async () => {
		const response = await harness.fetch("/.well-known/jmap", {}, null);
		expect(response.status).toBe(307);
		expect(response.headers.get("location")).toBe("https://mail.example.com/jmap/session");
		const other = await harness.app.handle(new Request("http://other.example.net/.well-known/jmap"));
		expect(other.headers.get("location")).toBe("https://mail.example.com/jmap/session");
	});

	test("without HTTPS in the public address the session follows the address of the request", async () => {
		const plain = await createHarness({ publicUrl: "http://localhost:3000" });

		try {
			const named = await plain.app.handle(new Request("http://localhost:3000/.well-known/jmap"));
			expect(named.headers.get("location")).toBe("http://localhost:3000/jmap/session");
			const other = await plain.app.handle(new Request("http://127.0.0.1:3000/jmap/session", { headers: { Authorization: plain.authorization } }));
			expect(((await other.json()) as { apiUrl: string }).apiUrl).toBe("http://127.0.0.1:3000/jmap/api");
		} finally {
			await plain.close();
		}
	});

	test("the push stream is kept open like the live events stream", async () => {
		const session = (await (await harness.fetch("/jmap/session")).json()) as { eventSourceUrl: string };
		const address = session.eventSourceUrl.replace("{types}", "*").replace("{closeafter}", "no").replace("{ping}", "60");
		expect(isStream(new Request(address))).toBe(true);
		expect(isStream(new Request("http://localhost/api/v1/events"))).toBe(true);
		expect(isStream(new Request("http://localhost/jmap/api"))).toBe(false);
		expect(isStream(new Request("http://localhost/jmap/eventsource/extra"))).toBe(false);
	});

	test("tells the client where other apps find JMAP", async () => {
		const capabilities = (await (await harness.fetch("/api/v1/capabilities", {}, null)).json()) as { mailAppJmap: { url: string } };
		expect(capabilities.mailAppJmap).toEqual({ url: "https://mail.example.com" });
	});

	test("asks for an app password", async () => {
		for (const authorization of [null, basic("info@example.com", "wrong"), basic("other@example.com", harness.secret), "Bearer something"]) {
			const response = await harness.fetch("/jmap/session", {}, authorization);
			expect(response.status).toBe(401);
			expect(response.headers.get("www-authenticate")).toContain("Basic");
			expect(response.headers.get("content-type")).toBe("application/problem+json");
		}

		expect((await post(JSON.stringify({ using: USING, methodCalls: [] }), { "Content-Type": "application/json", Authorization: "Basic !!!" })).status).toBe(
			401,
		);
	});

	test("describes the session", async () => {
		const response = await harness.fetch("/jmap/session");
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		const session = (await response.json()) as any;
		expect(Object.keys(session.capabilities)).toEqual(USING);
		expect(session.capabilities["urn:ietf:params:jmap:core"]).toMatchObject({ maxCallsInRequest: 64, maxObjectsInGet: 500, maxSizeUpload: 4 * 1024 * 1024 });
		expect(session.username).toBe("info@example.com");
		expect(Object.keys(session.accounts)).toEqual([harness.account.id]);
		expect(session.accounts[harness.account.id]).toMatchObject({ name: "info@example.com", isPersonal: true, isReadOnly: false });
		expect(session.primaryAccounts["urn:ietf:params:jmap:mail"]).toBe(harness.account.id);
		expect(session.apiUrl).toBe("https://mail.example.com/jmap/api");
		expect(session.uploadUrl).toBe("https://mail.example.com/jmap/upload/{accountId}/");
		expect(session.downloadUrl).toContain("{blobId}");
		expect(session.eventSourceUrl).toContain("{types}");
		const [echo] = await harness.api([["Core/echo", { hello: true }, "a"]]);
		expect(echo).toEqual(["Core/echo", { hello: true }, "a"]);
		const whole = (await (await post(JSON.stringify({ using: USING, methodCalls: [] }))).json()) as any;
		expect(whole.sessionState).toBe(session.state);
	});

	test("is not served when JMAP is off", async () => {
		const off = await createHarness({ jmap: false });

		try {
			const capabilities = (await (await off.fetch("/api/v1/capabilities", {}, null)).json()) as { mailAppJmap: unknown };
			expect(capabilities.mailAppJmap).toBeNull();
			expect((await off.fetch("/jmap/session")).status).toBe(404);
			expect((await off.fetch("/.well-known/jmap")).status).toBe(404);
			expect((await off.fetch("/jmap/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(404);
		} finally {
			await off.close();
		}
	});

	test("answers malformed requests with problem details", async () => {
		const problem = async (response: Response) => ({ status: response.status, ...((await response.json()) as { type: string; limit?: string }) });
		expect(await problem(await post("{nope"))).toMatchObject({ status: 400, type: "urn:ietf:params:jmap:error:notJSON" });
		expect(await problem(await post("{}", { "Content-Type": "text/plain" }))).toMatchObject({ status: 400, type: "urn:ietf:params:jmap:error:notJSON" });
		expect(await problem(await post(JSON.stringify({ using: USING })))).toMatchObject({ status: 400, type: "urn:ietf:params:jmap:error:notRequest" });
		expect(await problem(await post(JSON.stringify({ using: USING, methodCalls: [["Core/echo", {}]] })))).toMatchObject({
			type: "urn:ietf:params:jmap:error:notRequest",
		});
		expect(await problem(await post(JSON.stringify({ using: [...USING, "urn:example:other"], methodCalls: [] })))).toMatchObject({
			status: 400,
			type: "urn:ietf:params:jmap:error:unknownCapability",
		});
		const many = Array.from({ length: 65 }, (_, index) => ["Core/echo", {}, `c${index}`]);
		expect(await problem(await post(JSON.stringify({ using: USING, methodCalls: many })))).toMatchObject({
			status: 400,
			type: "urn:ietf:params:jmap:error:limit",
			limit: "maxCallsInRequest",
		});
		const large = JSON.stringify({ using: USING, methodCalls: [["Core/echo", { pad: "x".repeat(10 * 1024 * 1024) }, "a"]] });
		expect(await problem(await post(large))).toMatchObject({ status: 400, type: "urn:ietf:params:jmap:error:limit", limit: "maxSizeRequest" });
	});

	test("answers method errors inside the response", async () => {
		const replies = await harness.api([
			["Nope/get", { accountId: harness.account.id }, "a"],
			["Mailbox/get", { accountId: harness.other.id }, "b"],
			["Mailbox/get", {}, "c"],
			["Mailbox/get", { accountId: harness.account.id, ids: "INBOX" }, "d"],
			["Core/echo", { ok: 1 }, "e"],
		]);
		expect(replies.map((reply) => [reply[0], reply[1].type ?? null, reply[2]])).toEqual([
			["error", "unknownMethod", "a"],
			["error", "accountNotFound", "b"],
			["error", "invalidArguments", "c"],
			["error", "invalidArguments", "d"],
			["Core/echo", null, "e"],
		]);
		const [mail] = await harness.api([["Mailbox/get", { accountId: harness.account.id }, "a"]], { using: ["urn:ietf:params:jmap:core"] });
		expect(mail).toEqual(["error", { type: "unknownMethod" }, "a"]);
	});

	test("resolves result references", async () => {
		await harness.add("INBOX", "From: a@example.org\r\nSubject: One\r\n\r\nbody\r\n", "2026-11-04T10:00:00Z");
		await harness.add("INBOX", "From: b@example.org\r\nSubject: Two\r\n\r\nbody\r\n", "2026-11-05T10:00:00Z");
		const replies = await harness.api([
			["Email/query", { accountId: harness.account.id }, "q"],
			["Email/get", { accountId: harness.account.id, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["subject", "threadId"] }, "g"],
			["Thread/get", { accountId: harness.account.id, "#ids": { resultOf: "g", name: "Email/get", path: "/list/*/threadId" } }, "t"],
			["Email/get", { accountId: harness.account.id, "#ids": { resultOf: "q", name: "Email/get", path: "/ids" } }, "bad1"],
			["Email/get", { accountId: harness.account.id, "#ids": { resultOf: "q", name: "Email/query", path: "/missing" } }, "bad2"],
			["Email/get", { accountId: harness.account.id, ids: [], "#ids": { resultOf: "q", name: "Email/query", path: "/ids" } }, "bad3"],
		]);
		expect(replies[1]![1].list.map((email: any) => email.subject)).toEqual(["Two", "One"]);
		expect(replies[2]![1].list).toHaveLength(2);
		expect(replies.slice(3).map((reply) => reply[1].type)).toEqual(["invalidResultReference", "invalidResultReference", "invalidArguments"]);
	});

	test("keeps mailboxes apart", async () => {
		const mine = await harness.add("INBOX", "From: a@example.org\r\nSubject: Mine\r\n\r\nsecret\r\n", "2026-11-04T10:00:00Z");
		const theirs = basic("other@example.com", harness.otherSecret);
		const [get] = await harness.api([["Email/get", { accountId: harness.other.id, ids: [mine] }, "a"]], { authorization: theirs });
		expect(get![1]).toMatchObject({ list: [], notFound: [mine] });
		expect((await harness.fetch(`/jmap/download/${harness.other.id}/E${mine}/m.eml`, {}, theirs)).status).toBe(404);
		expect((await harness.fetch(`/jmap/download/${harness.account.id}/E${mine}/m.eml`, {}, theirs)).status).toBe(404);
		expect((await harness.fetch(`/jmap/download/${harness.account.id}/E${mine}/m.eml`)).status).toBe(200);
		const [crossed] = await harness.api([["Email/get", { accountId: harness.account.id, ids: [mine] }, "a"]], { authorization: theirs });
		expect(crossed![1].type).toBe("accountNotFound");
	});
});
