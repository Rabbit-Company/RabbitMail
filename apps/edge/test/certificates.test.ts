import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCertificateStore } from "../src/certificates.ts";

test("edge stores active and pending certificates atomically with private permissions", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rabbitmail-dane-certs-"));
	try {
		const store = new FileCertificateStore(directory);
		const current = { cert: "current certificate", key: "current private key" };
		const next = { cert: "next certificate", key: "next private key" };
		await store.saveCertificate(current);
		await store.savePendingCertificate(next);
		expect(await store.loadCertificate()).toEqual(current);
		expect(await store.loadPendingCertificate()).toEqual(next);
		expect((await stat(join(directory, "acme", "material.json"))).mode & 0o777).toBe(0o600);
		expect((await stat(join(directory, "acme", "pending.json"))).mode & 0o777).toBe(0o600);
		await store.saveCertificate(next);
		await store.clearPendingCertificate();
		expect(await store.loadCertificate()).toEqual(next);
		expect(await store.loadPendingCertificate()).toBeNull();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
