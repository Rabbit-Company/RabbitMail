import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CertificateManager, type CertificateMaterial, type CertificateStore, type StoredAcmeAccount } from "../src/index.ts";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "../../../apps/server/test/fixtures", name)).text();

function store(initial: CertificateMaterial | null, pending: CertificateMaterial | null = null) {
	let active = initial;
	let staged = pending;
	const repository: CertificateStore = {
		async loadCertificate() {
			return active;
		},
		async saveCertificate(material) {
			active = material;
		},
		async loadPendingCertificate() {
			return staged;
		},
		async savePendingCertificate(material) {
			staged = material;
		},
		async clearPendingCertificate() {
			staged = null;
		},
		async loadAccount() {
			return null;
		},
		async saveAccount(_account: StoredAcmeAccount) {},
	};
	return { repository, active: () => active, pending: () => staged };
}

async function until(predicate: () => boolean): Promise<void> {
	for (let index = 0; index < 100; index += 1) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error("Certificate manager did not finish");
}

describe("certificate activation for DANE", () => {
	test("retains the old certificate and pending key when DNS publishing fails", async () => {
		const old = { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") };
		const next = { cert: await fixture("dane-leaf-cert.pem"), key: await fixture("dane-leaf-key.pem") };
		const saved = store(old);
		const manager = new CertificateManager({
			hostname: "mx.dane.example",
			directoryUrl: "https://unused.invalid",
			store: saved.repository,
			onCertificate: () => {},
			issue: async () => next,
			beforeActivate: async () => {
				throw new Error("TLSA DNSSEC validation failed");
			},
		});
		await manager.start();
		try {
			await until(() => manager.status.state === "failed");
			expect(saved.active()?.cert).toBe(old.cert);
			expect(saved.pending()?.cert).toBe(next.cert);
			expect(manager.status.error).toContain("DNSSEC");
		} finally {
			manager.stop();
		}
	});

	test("keeps the existing certificate stored until DNS preparation completes", async () => {
		const old = { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") };
		const next = { cert: await fixture("dane-leaf-cert.pem"), key: await fixture("dane-leaf-key.pem") };
		const saved = store(old);
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const applied: string[] = [];
		const manager = new CertificateManager({
			hostname: "mx.dane.example",
			directoryUrl: "https://unused.invalid",
			store: saved.repository,
			onCertificate: (material) => {
				applied.push(material.cert);
			},
			issue: async () => next,
			beforeActivate: async () => blocked,
		});
		await manager.start();
		try {
			await until(() => saved.pending() !== null);
			expect(saved.active()?.cert).toBe(old.cert);
			expect(applied).toEqual([]);
			release();
			await until(() => saved.active()?.cert === next.cert);
			expect(applied.at(-1)).toBe(next.cert);
			expect(saved.pending()).toBeNull();
		} finally {
			release();
			manager.stop();
		}
	});

	test("resumes a pending certificate after restart", async () => {
		const old = { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") };
		const next = { cert: await fixture("dane-leaf-cert.pem"), key: await fixture("dane-leaf-key.pem") };
		const saved = store(old, next);
		let issued = false;
		const manager = new CertificateManager({
			hostname: "mx.dane.example",
			directoryUrl: "https://unused.invalid",
			store: saved.repository,
			onCertificate: () => {},
			issue: async () => {
				issued = true;
				return next;
			},
			beforeActivate: async () => {},
		});
		await manager.start();
		try {
			await until(() => saved.active()?.cert === next.cert);
			expect(issued).toBe(false);
			expect(saved.pending()).toBeNull();
		} finally {
			manager.stop();
		}
	});
});
