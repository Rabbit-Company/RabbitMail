import { expect, test } from "bun:test";
import { fromBase64, parseCertificate, selfIssued } from "../src/index.ts";
import { ROOTS, ROOTS_SOURCE } from "../src/roots.ts";

test("every bundled root is a certificate authority that can still be read", async () => {
	expect(ROOTS_SOURCE).toContain("Mozilla");
	expect(ROOTS.length).toBeGreaterThan(50);
	const seen = new Set<string>();

	for (const encoded of ROOTS) {
		const root = await parseCertificate(fromBase64(encoded));
		expect(root.ca).toBe(true);
		expect(selfIssued(root)).toBe(true);
		expect(root.unknownCritical).toBe(false);
		expect(["rsa", "ec"]).toContain(root.key.type);
		expect(root.issuerLabel).not.toBe("");
		seen.add(root.fingerprint);
	}

	expect(seen.size).toBe(ROOTS.length);
});
