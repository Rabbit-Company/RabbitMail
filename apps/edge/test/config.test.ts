import { afterEach, describe, expect, test } from "bun:test";
import { LETS_ENCRYPT_DIRECTORY } from "@rabbitmail/acme";
import { loadEdgeConfig } from "../src/config.ts";

const saved = { ...Bun.env };

function withEnv(values: Record<string, string>): void {
	for (const key of Object.keys(Bun.env)) {
		if (key.startsWith("RABBITMAIL_EDGE_")) {
			delete Bun.env[key];
		}
	}

	Object.assign(Bun.env, { RABBITMAIL_EDGE_HOSTNAME: "mx1.example.net" }, values);
}

describe("edge configuration", () => {
	afterEach(() => {
		for (const key of Object.keys(Bun.env)) {
			if (!(key in saved)) {
				delete Bun.env[key];
			}
		}

		Object.assign(Bun.env, saved);
	});

	test("gets certificates from Let's Encrypt by default on a public edge", () => {
		withEnv({});
		const config = loadEdgeConfig();
		expect(config.certificates).toBe("acme");
		expect(config.acmeDirectory).toBe(LETS_ENCRYPT_DIRECTORY);
		expect(config.httpPort).toBe(80);
	});

	test("uses certificate files when they are given", () => {
		withEnv({ RABBITMAIL_EDGE_TLS_CERT_PATH: "/certs/a.pem", RABBITMAIL_EDGE_TLS_KEY_PATH: "/certs/b.pem" });
		expect(loadEdgeConfig().certificates).toBe("files");
		withEnv({ RABBITMAIL_EDGE_TLS_CERT_PATH: "/certs/a.pem" });
		expect(() => loadEdgeConfig()).toThrow("Set both");
	});

	test("needs a certificate for a public link and allows none on this machine", () => {
		withEnv({ RABBITMAIL_EDGE_ACME: "false" });
		expect(() => loadEdgeConfig()).toThrow("needs a certificate");
		withEnv({ RABBITMAIL_EDGE_LINK_HOST: "127.0.0.1" });
		expect(loadEdgeConfig().certificates).toBe("none");
		withEnv({ RABBITMAIL_EDGE_ACME_EMAIL: "not an address" });
		expect(() => loadEdgeConfig()).toThrow("email address");
	});
});
