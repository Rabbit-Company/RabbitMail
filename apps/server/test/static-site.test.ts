import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";

describe("bundled web apps", () => {
	let root: string;
	let app: ReturnType<typeof createServerApp>;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "rabbitmail-static-"));
		await mkdir(join(root, "client"));
		await mkdir(join(root, "admin"));
		await Bun.write(join(root, "client/index.html"), "<title>client</title>");
		await Bun.write(join(root, "client/chunk-abc123.js"), "console.log('client')");
		await Bun.write(join(root, "admin/index.html"), "<title>admin</title>");
		await Bun.write(join(root, "secret.txt"), "outside the web roots");
		app = createServerApp({
			allowedOrigins: ["https://mail.example.com"],
			clientDirectory: join(root, "client"),
			adminDirectory: join(root, "admin"),
		});
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const get = (path: string, method = "GET") => app.handle(new Request(`http://localhost${path}`, { method }));

	test("serves the client, the admin console and long-lived assets", async () => {
		const client = await get("/");
		const asset = await get("/chunk-abc123.js");

		expect(await client.text()).toBe("<title>client</title>");
		expect(client.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(client.headers.get("cache-control")).toBe("no-cache");
		expect(await (await get("/some/deep/link")).text()).toBe("<title>client</title>");
		expect(await asset.text()).toBe("console.log('client')");
		expect(asset.headers.get("cache-control")).toContain("immutable");
		expect((await get("/admin")).headers.get("location")).toBe("/admin/");
		expect(await (await get("/admin/")).text()).toBe("<title>admin</title>");
		expect((await get("/", "HEAD")).status).toBe(200);
	});

	test("never leaves the web roots or shadows the API", async () => {
		for (const path of [
			"/../secret.txt",
			"/%2e%2e/secret.txt",
			"/..%2fsecret.txt",
			"/admin/../../secret.txt",
			"/admin/%2e%2e%2f%2e%2e%2fsecret.txt",
			"/missing.js",
			"/%00",
		]) {
			const response = await get(path);
			expect(await response.text()).not.toContain("outside the web roots");
		}

		expect((await get("/missing.js")).status).toBe(404);
		expect((await get("/api/v1/unknown")).status).toBe(404);
		expect((await get("/api/v1/unknown")).headers.get("content-type")).toContain("json");
		expect(await (await get("/health")).json()).toMatchObject({ status: "ok" });
		expect((await get("/", "POST")).status).toBe(404);
	});

	test("serves nothing when no web apps are configured", async () => {
		const bare = createServerApp({ allowedOrigins: [] });
		expect((await bare.handle(new Request("http://localhost/"))).status).toBe(404);
	});

	test("counts sign-in attempts per visitor only behind a trusted proxy", async () => {
		// Every request arrives from a reverse proxy at 10.0.0.1, which names the visitor in X-Forwarded-For
		const proxy = { requestIP: () => ({ address: "10.0.0.1" }) };
		const attempt = (target: ReturnType<typeof createServerApp>, visitor: string) =>
			target.handleBun(
				new Request("http://localhost/api/v1/auth/login", {
					method: "POST",
					headers: { "Content-Type": "application/json", "X-Forwarded-For": visitor },
					body: "{}",
				}),
				proxy,
			);
		const database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const services = {
			accounts: new AccountRepository(database),
			sessions: new SessionRepository(database),
		};
		const direct = createServerApp({ allowedOrigins: [] }, services);
		const proxied = createServerApp({ allowedOrigins: [], trustedProxies: ["10.0.0.0/8", "fd00::/8"] }, services);
		let directLimited = 0;
		let proxiedLimited = 0;

		for (let index = 0; index < 30; index += 1) {
			directLimited += (await attempt(direct, `203.0.113.${index}`)).status === 429 ? 1 : 0;
			proxiedLimited += (await attempt(proxied, `203.0.113.${index}`)).status === 429 ? 1 : 0;
		}

		await database.close({ timeout: 0 });
		expect(directLimited).toBe(20);
		expect(proxiedLimited).toBe(0);
	});
});
