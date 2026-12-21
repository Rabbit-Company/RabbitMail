import { describe, expect, test } from "bun:test";
import { createServerApp } from "../src/app.ts";
import packageJson from "../package.json";

describe("server application", () => {
	test("reports health without exposing implementation details", async () => {
		const app = createServerApp({ allowedOrigins: ["https://mail.example.com"] });
		const response = await app.handle(new Request("http://localhost/health"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			status: "ok",
			service: "rabbitmail-server",
		});
	});

	test("advertises the encrypted storage capability", async () => {
		const app = createServerApp({ allowedOrigins: ["https://mail.example.com"] });
		const response = await app.handle(new Request("http://localhost/api/v1/capabilities"));
		const body = (await response.json()) as Record<string, unknown>;

		expect(response.status).toBe(200);
		expect(body.storageEncryption).toBe("X448-MLKEM1024");
		expect(body.passwordAuthentication).toBe("Argon2id");
		expect(body.serverVersion).toBe(packageJson.version);
	});

	test("allows credentialed requests from a configured client origin", async () => {
		const origin = "http://localhost:3001";
		const app = createServerApp({ allowedOrigins: [origin] });
		const response = await app.handle(
			new Request("http://127.0.0.1:3000/api/v1/capabilities", {
				headers: { Origin: origin },
			}),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe(origin);
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
	});

	test("answers local development preflight requests", async () => {
		const origin = "http://127.0.0.1:3001";
		const app = createServerApp({ allowedOrigins: [origin] });
		const response = await app.handle(
			new Request("http://127.0.0.1:3000/api/v1/auth/me", {
				method: "OPTIONS",
				headers: {
					Origin: origin,
					"Access-Control-Request-Method": "GET",
				},
			}),
		);

		expect(response.status).toBeLessThan(300);
		expect(response.headers.get("access-control-allow-origin")).toBe(origin);
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
	});
});
