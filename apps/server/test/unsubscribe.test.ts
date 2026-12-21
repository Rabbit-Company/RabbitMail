import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { OneClickUnsubscriber, oneClickUrl, UnsubscribeError } from "../src/mail/unsubscribe.ts";

const origin = "http://localhost:5173";

describe("one-click unsubscribe", () => {
	let certificate: string;
	let key: string;
	let server: ReturnType<typeof Bun.serve> | undefined;
	const received: Array<{ method: string; type: string | null; body: string; path: string }> = [];

	beforeAll(async () => {
		certificate = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text();
		key = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text();
	});

	afterEach(() => {
		server?.stop(true);
		server = undefined;
		received.length = 0;
	});

	function listen(status: number, headers: Record<string, string> = {}) {
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			tls: { cert: certificate, key },
			fetch: async (request) => {
				received.push({ method: request.method, type: request.headers.get("content-type"), body: await request.text(), path: new URL(request.url).pathname });
				return new Response("ok", { status, headers });
			},
		});
		return new OneClickUnsubscriber({
			allowPrivateHosts: true,
			ca: certificate,
			resolve: async () => ({ address: "127.0.0.1", servername: "mail.example.test" }),
		});
	}

	test("posts the one-click body to the sender's address", async () => {
		const unsubscriber = listen(200);
		await unsubscriber.send(`https://mail.example.test:${server!.port}/unsubscribe/abc?list=news`);

		expect(received).toEqual([{ method: "POST", type: "application/x-www-form-urlencoded", body: "List-Unsubscribe=One-Click", path: "/unsubscribe/abc" }]);
	});

	test("reports refusals and redirects", async () => {
		const refusing = listen(500);
		await expect(refusing.send(`https://mail.example.test:${server!.port}/u`)).rejects.toThrow("status 500");
		server!.stop(true);
		const redirecting = listen(302, { Location: "https://elsewhere.example/" });
		await expect(redirecting.send(`https://mail.example.test:${server!.port}/u`)).rejects.toThrow("redirected");
		expect(received.map((item) => item.path)).toEqual(["/u", "/u"]);
	});

	test("refuses a certificate it does not trust", async () => {
		listen(200);
		const untrusting = new OneClickUnsubscriber({ allowPrivateHosts: true, resolve: async () => ({ address: "127.0.0.1", servername: "mail.example.test" }) });

		await expect(untrusting.send(`https://mail.example.test:${server!.port}/u`)).rejects.toThrow("could not be reached");
		await Bun.sleep(50);
		expect(received).toEqual([]);
	});

	test("accepts only plain https addresses and refuses private servers", async () => {
		expect(oneClickUrl("https://news.example.com/u?id=1")?.hostname).toBe("news.example.com");
		expect(oneClickUrl("http://news.example.com/u")).toBeNull();
		expect(oneClickUrl("mailto:leave@news.example.com")).toBeNull();
		expect(oneClickUrl("https://user:pass@news.example.com/u")).toBeNull();
		expect(oneClickUrl("https://news.example.com:8443/u")).toBeNull();
		expect(oneClickUrl(`https://news.example.com/${"a".repeat(2100)}`)).toBeNull();
		const unsubscriber = new OneClickUnsubscriber();

		for (const url of ["https://127.0.0.1/u", "https://10.1.2.3/u", "https://[::1]/u", "https://localhost/u", "http://news.example.com/u"]) {
			await expect(unsubscriber.send(url)).rejects.toThrow();
		}
	});
});

describe("unsubscribe route", () => {
	test("sends for a signed-in user and explains failures", async () => {
		const database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const sent: string[] = [];
		const app = createServerApp(
			{ allowedOrigins: [origin] },
			{
				accounts,
				sessions,
				unsubscriber: {
					send: async (url: string) => {
						if (url.includes("broken")) {
							throw new UnsubscribeError("The sender's server refused the request with status 500");
						}

						if (url.includes("crash")) {
							throw new Error("socket detail that stays on the server");
						}

						sent.push(url);
					},
				},
			},
		);
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email: "owner@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		const post = (body: unknown, headers: Record<string, string> = { Cookie: cookie }) =>
			app.handle(
				new Request("http://localhost/api/v1/unsubscribe", {
					method: "POST",
					headers: { "Content-Type": "application/json", Origin: origin, ...headers },
					body: JSON.stringify(body),
				}),
			);

		expect((await post({ url: "https://news.example.com/u" })).status).toBe(204);
		expect(sent).toEqual(["https://news.example.com/u"]);
		expect((await post({ url: "https://news.example.com/u" }, {})).status).toBe(401);
		expect((await post({ url: 5 })).status).toBe(400);
		expect((await post({ url: "https://news.example.com/u", extra: 1 })).status).toBe(400);
		const refused = await post({ url: "https://broken.example.com/u" });
		expect(refused.status).toBe(502);
		expect(await refused.json()).toEqual({ error: "The sender's server refused the request with status 500" });
		expect(await (await post({ url: "https://crash.example.com/u" })).json()).toEqual({ error: "The unsubscribe request failed" });

		for (let index = 0; index < 60; index += 1) {
			await post({ url: "https://news.example.com/u" });
		}

		expect((await post({ url: "https://news.example.com/u" })).status).toBe(429);
		await database.close({ timeout: 0 });
	});
});
