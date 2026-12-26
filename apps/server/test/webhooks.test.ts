import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { MAX_WEBHOOKS, WebhookRepository } from "../src/database/webhook-repository.ts";
import { WEBHOOK_RETRY_DELAYS_MS, WebhookService } from "../src/services/webhooks.ts";
import { ApiKeyRepository } from "../src/database/api-key-repository.ts";

const origin = "https://mail.example.com";

describe("webhooks", () => {
	let certificate: string;
	let key: string;
	let database: SQL;
	let accounts: AccountRepository;
	let account: Account;
	let server: ReturnType<typeof Bun.serve> | undefined;
	let status: number;
	const received: Array<{ headers: Headers; body: string; path: string }> = [];

	beforeAll(async () => {
		certificate = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text();
		key = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text();
	});

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		account = await accounts.create({
			email: "dana@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("client-only master password")).registration,
		});
		status = 200;
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			tls: { cert: certificate, key },
			fetch: async (request) => {
				received.push({ headers: request.headers, body: await request.text(), path: new URL(request.url).pathname });
				return new Response("ok", { status, headers: status === 302 ? { Location: "https://elsewhere.example/" } : {} });
			},
		});
	});

	afterEach(async () => {
		server?.stop(true);
		server = undefined;
		received.length = 0;
		await database.close({ timeout: 0 });
	});

	function service(options: { local?: boolean } = { local: true }) {
		return new WebhookService(
			new WebhookRepository(database),
			new SecretCipher(new Uint8Array(32).fill(3)),
			options.local ? { allowPrivateHosts: true, ca: certificate, resolve: async () => ({ address: "127.0.0.1", servername: "mail.example.test" }) } : {},
		);
	}

	const hookUrl = () => `https://mail.example.test:${server!.port}/rabbitmail`;

	test("sends signed events that a Standard Webhooks receiver accepts", async () => {
		const webhooks = service();
		const created = await webhooks.create(account.id, hookUrl());
		expect(created.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/u);

		const now = new Date("2027-01-15T09:30:00Z");
		await webhooks.emit(account.id, "email.delivered", { id: "tracked-1", to: "friend@remote.example" }, now);
		expect(await webhooks.runOnce(now)).toBe(1);

		const [request] = received;
		expect(request?.path).toBe("/rabbitmail");
		expect(JSON.parse(request!.body)).toEqual({
			type: "email.delivered",
			timestamp: now.toISOString(),
			data: { id: "tracked-1", to: "friend@remote.example" },
		});
		const id = request!.headers.get("webhook-id")!;
		const timestamp = request!.headers.get("webhook-timestamp")!;
		expect(id).toMatch(/^msg_[0-9a-f-]{36}$/u);
		expect(timestamp).toBe(String(now.valueOf() / 1000));
		const expected = createHmac("sha256", Buffer.from(created.secret.slice(6), "base64"))
			.update(`${id}.${timestamp}.${request!.body}`)
			.digest("base64");
		expect(request!.headers.get("webhook-signature")).toBe(`v1,${expected}`);

		expect(await webhooks.runOnce(new Date(now.valueOf() + 60 * 60_000))).toBe(0);
		expect(received).toHaveLength(1);
		expect((await webhooks.list(account.id))[0]?.lastResult).toBe("Delivered with status 200");
	});

	test("retries refused events with growing delays and gives up after the last one", async () => {
		const webhooks = service();
		await webhooks.create(account.id, hookUrl());
		status = 500;
		let now = new Date("2027-01-15T09:30:00Z");
		await webhooks.emit(account.id, "email.bounced", { id: "tracked-1" }, now);

		expect(await webhooks.runOnce(now)).toBe(0);
		expect(received).toHaveLength(1);
		expect(await webhooks.runOnce(new Date(now.valueOf() + 30_000))).toBe(0);
		expect(received).toHaveLength(1);

		for (const delay of WEBHOOK_RETRY_DELAYS_MS) {
			now = new Date(now.valueOf() + delay);
			await webhooks.runOnce(now);
		}

		expect(received).toHaveLength(WEBHOOK_RETRY_DELAYS_MS.length + 1);
		expect(new Set(received.map((request) => request.headers.get("webhook-id"))).size).toBe(1);
		expect(await database`SELECT * FROM rabbitmail_webhook_events`).toHaveLength(0);
		expect((await webhooks.list(account.id))[0]?.lastResult).toBe(`Gave up after ${WEBHOOK_RETRY_DELAYS_MS.length + 1} attempts: Refused with status 500`);
	});

	test("does not follow redirects", async () => {
		const webhooks = service();
		const created = await webhooks.create(account.id, hookUrl());
		status = 302;

		expect(await webhooks.test(account.id, created.id)).toEqual({ ok: false, result: "Redirects are not followed, got status 302" });
		expect(received).toHaveLength(1);
	});

	test("checks the certificate of the webhook server", async () => {
		const webhooks = new WebhookService(new WebhookRepository(database), new SecretCipher(new Uint8Array(32).fill(3)), {
			allowPrivateHosts: true,
			ca: certificate,
			resolve: async () => ({ address: "127.0.0.1", servername: "other.example.test" }),
		});
		const created = await webhooks.create(account.id, `https://other.example.test:${server!.port}/rabbitmail`);

		expect(await webhooks.test(account.id, created.id)).toEqual({ ok: false, result: "The webhook address could not be reached" });
		expect(received).toHaveLength(0);
	});

	test("refuses addresses that are not public https servers", async () => {
		const webhooks = service({ local: false });

		for (const [url, problem] of [
			["http://hooks.example.com/", "https://"],
			["https://user:pass@hooks.example.com/", "user name"],
			["https://hooks.example.com/#part", "fragment"],
			["https://127.0.0.1/hook", "public server"],
			["https://[::1]/hook", "public server"],
			["https://10.0.0.8/hook", "public server"],
			["not a url", "valid URL"],
		] as const) {
			await expect(webhooks.create(account.id, url)).rejects.toThrow(problem);
		}

		expect(await webhooks.list(account.id)).toEqual([]);
	});

	test("sends each webhook only the events it chose and keeps queued events encrypted", async () => {
		const webhooks = service();
		const delivery = await webhooks.create(account.id, `${hookUrl()}/delivery`);
		const incoming = await webhooks.create(account.id, `${hookUrl()}/incoming`, ["received"]);
		expect(delivery.events).toEqual(["delivery"]);
		expect(incoming.events).toEqual(["received"]);
		expect(await webhooks.wants(account.id, "email.received")).toBe(true);

		const now = new Date("2027-01-15T09:30:00Z");
		await webhooks.emit(account.id, "email.received", { id: "in-1", message: { subject: "Your code is 481516" } }, now);
		await webhooks.emit(account.id, "email.delivered", { id: "out-1" }, now);
		const queued = await database<Array<{ webhook_id: string; payload: string }>>`SELECT webhook_id, payload FROM rabbitmail_webhook_events`;
		expect(queued.map((row) => row.webhook_id).sort()).toEqual([delivery.id, incoming.id].sort());
		expect(queued.every((row) => row.payload.startsWith("sealed:") && !row.payload.includes("481516") && !row.payload.includes("out-1"))).toBe(true);

		expect(await webhooks.runOnce(now)).toBe(2);
		const byPath = Object.fromEntries(
			received.map((request) => [request.path, JSON.parse(request.body) as { type: string; timestamp: string; data: unknown }]),
		);
		expect(byPath["/rabbitmail/incoming"]).toEqual({
			type: "email.received",
			timestamp: now.toISOString(),
			data: { id: "in-1", message: { subject: "Your code is 481516" } },
		});
		expect(byPath["/rabbitmail/delivery"]?.type).toBe("email.delivered");

		await database`
      INSERT INTO rabbitmail_webhook_events (id, webhook_id, payload, attempts, next_attempt_at, lease_until, created_at)
      VALUES (${crypto.randomUUID()}, ${delivery.id}, ${JSON.stringify({ type: "email.bounced", timestamp: now.toISOString(), data: { id: "old" } })}, 0, ${now.toISOString()}, ${null}, ${now.toISOString()})
    `;
		expect(await webhooks.runOnce(now)).toBe(1);
		expect(JSON.parse(received.at(-1)!.body).data).toEqual({ id: "old" });

		await webhooks.delete(account.id, incoming.id);
		expect(await webhooks.wants(account.id, "email.received")).toBe(false);
	});

	test("limits webhooks per account and stores the secret encrypted", async () => {
		const webhooks = service();

		for (let index = 0; index < MAX_WEBHOOKS; index += 1) {
			await webhooks.create(account.id, `${hookUrl()}/${index}`);
		}

		await expect(webhooks.create(account.id, hookUrl())).rejects.toThrow(`at most ${MAX_WEBHOOKS}`);
		const rows = await database<Array<{ secret_envelope: string }>>`SELECT secret_envelope FROM rabbitmail_webhooks`;
		expect(rows.every((row) => !row.secret_envelope.includes("whsec_"))).toBe(true);
	});

	test("can be managed with an API key that has the webhooks scope", async () => {
		const keys = new ApiKeyRepository(database);
		const app = createServerApp({ allowedOrigins: [origin] }, { accounts, sessions: new SessionRepository(database), webhooks: service(), apiKeys: keys });
		const allowed = (await keys.create(account.id, "Hooks", ["webhooks"])).secret;
		const sendOnly = (await keys.create(account.id, "Mail", ["send"])).secret;
		const call = (key: string, method: string, path: string, body?: unknown) =>
			app.handle(
				new Request(`http://localhost${path}`, {
					method,
					headers: { Authorization: `Bearer ${key}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
					...(body !== undefined && { body: JSON.stringify(body) }),
				}),
			);

		const created = await call(allowed, "POST", "/api/v1/webhooks", { url: hookUrl(), events: ["received"] });
		expect(created.status).toBe(201);
		const { webhook } = (await created.json()) as { webhook: { id: string; events: string[] } };
		expect(webhook.events).toEqual(["received"]);
		expect((await call(allowed, "GET", "/api/v1/webhooks")).status).toBe(200);

		const refused = await call(sendOnly, "GET", "/api/v1/webhooks");
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toBe("This API key cannot manage webhooks");
		expect((await call("rmk_" + "x".repeat(43), "GET", "/api/v1/webhooks")).status).toBe(401);
		expect((await call(allowed, "DELETE", `/api/v1/webhooks/${webhook.id}`)).status).toBe(204);
	});

	test("are managed through the account API", async () => {
		const sessions = new SessionRepository(database);
		const cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		const app = createServerApp({ allowedOrigins: [origin] }, { accounts, sessions, webhooks: service() });
		const call = (method: string, path: string, body?: unknown, from = origin) =>
			app.handle(
				new Request(`http://localhost${path}`, {
					method,
					headers: { Origin: from, Cookie: cookie, ...(body !== undefined && { "Content-Type": "application/json" }) },
					...(body !== undefined && { body: JSON.stringify(body) }),
				}),
			);

		const created = await call("POST", "/api/v1/webhooks", { url: hookUrl() });
		expect(created.status).toBe(201);
		const { webhook } = (await created.json()) as { webhook: { id: string; secret: string } };
		expect(webhook.secret).toStartWith("whsec_");

		const listed = await (await call("GET", "/api/v1/webhooks")).text();
		expect(listed).not.toContain("whsec_");

		const tested = (await (await call("POST", `/api/v1/webhooks/${webhook.id}/test`)).json()) as { ok: boolean };
		expect(tested.ok).toBe(true);
		expect(JSON.parse(received[0]!.body).type).toBe("webhook.test");

		expect((await call("POST", "/api/v1/webhooks", { url: "http://hooks.example.com/" })).status).toBe(400);

		for (const events of [[], ["sent"], ["received", "received"], "received"]) {
			expect((await call("POST", "/api/v1/webhooks", { url: hookUrl(), events })).status).toBe(400);
		}

		const both = (await (await call("POST", "/api/v1/webhooks", { url: `${hookUrl()}/both`, events: ["received", "delivery"] })).json()) as {
			webhook: { events: string[] };
		};
		expect(both.webhook.events).toEqual(["delivery", "received"]);
		expect(((await (await call("GET", "/api/v1/webhooks")).json()) as { webhooks: Array<{ events: string[] }> }).webhooks.map((item) => item.events)).toEqual([
			["delivery"],
			["delivery", "received"],
		]);
		expect((await call("POST", "/api/v1/webhooks", { url: hookUrl() }, "https://evil.example")).status).toBe(403);
		expect((await call("DELETE", `/api/v1/webhooks/${webhook.id}`)).status).toBe(204);
		expect((await call("POST", `/api/v1/webhooks/${webhook.id}/test`)).status).toBe(404);
	});
});
