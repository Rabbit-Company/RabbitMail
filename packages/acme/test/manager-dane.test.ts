import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CertificateManager, type CertificateMaterial, type CertificateStore, type StoredAcmeAccount } from "../src/index.ts";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "../../../apps/server/test/fixtures", name)).text();

async function selfSigned(hostname: string): Promise<CertificateMaterial> {
	const directory = await mkdtemp(join(tmpdir(), "rabbitmail-acme-"));
	try {
		const key = join(directory, "key.pem");
		const cert = join(directory, "cert.pem");
		const process = Bun.spawn(
			[
				"openssl",
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:P-256",
				"-nodes",
				"-days",
				"90",
				"-subj",
				`/CN=${hostname}`,
				"-addext",
				`subjectAltName=DNS:${hostname}`,
				"-keyout",
				key,
				"-out",
				cert,
			],
			{ stdout: "ignore", stderr: "ignore" },
		);
		expect(await process.exited).toBe(0);
		return { cert: await Bun.file(cert).text(), key: await Bun.file(key).text() };
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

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
	for (let index = 0; index < 200; index += 1) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error("Certificate manager did not finish");
}

const next = async () => ({ cert: await fixture("dane-leaf-cert.pem"), key: await fixture("dane-leaf-key.pem") });

describe("certificate activation for DANE", () => {
	test("retains the old certificate and pending key when DNS publishing fails", async () => {
		const old = await selfSigned("mx.dane.example");
		const pending = await next();
		const saved = store(old, pending);
		const manager = new CertificateManager({
			hostname: "mx.dane.example",
			directoryUrl: "https://127.0.0.1:1/directory",
			store: saved.repository,
			onCertificate: () => {},
			beforeActivate: async () => {
				throw new Error("TLSA DNSSEC validation failed");
			},
		});
		await manager.start();
		try {
			await until(() => manager.status.state === "failed");
			expect(saved.active()?.cert).toBe(old.cert);
			expect(saved.pending()?.cert).toBe(pending.cert);
			expect(manager.status).toMatchObject({ hostname: "mx.dane.example", state: "failed" });
			expect(manager.status.error).toContain("DNSSEC");
			expect(manager.status.nextAttemptAt).not.toBeNull();
			expect(manager.status.notAfter).not.toBeNull();
		} finally {
			manager.stop();
		}
	});

	test("keeps the existing certificate stored until DNS preparation completes and passes the current certificate first", async () => {
		const old = await selfSigned("mx.dane.example");
		const pending = await next();
		const saved = store(old, pending);
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const applied: CertificateMaterial[] = [];
		const before: [string | undefined, string][] = [];
		const after: [string | undefined, string][] = [];
		const manager = new CertificateManager({
			hostname: "mx.dane.example",
			directoryUrl: "https://127.0.0.1:1/directory",
			store: saved.repository,
			onCertificate: (material) => {
				applied.push(material);
			},
			beforeActivate: async (current, upcoming) => {
				before.push([current?.cert, upcoming.cert]);
				await blocked;
			},
			afterActivate: async (current, activated) => {
				after.push([current?.cert, activated.cert]);
			},
		});
		await manager.start();
		try {
			expect(applied).toEqual([old]);
			expect(manager.status).toMatchObject({ state: "ready", error: null, nextAttemptAt: null });
			await until(() => before.length === 1);
			expect(saved.active()?.cert).toBe(old.cert);
			release();
			await until(() => saved.active()?.cert === pending.cert);
			await until(() => after.length === 1);
			expect(before).toEqual([[old.cert, pending.cert]]);
			expect(after).toEqual([[old.cert, pending.cert]]);
			expect(applied.at(-1)).toEqual(pending);
			expect(saved.pending()).toBeNull();
		} finally {
			release();
			manager.stop();
		}
	});

	test("refuses DANE hooks without pending certificate storage", () => {
		const { repository } = store(null);
		const { loadPendingCertificate: _load, savePendingCertificate: _save, clearPendingCertificate: _clear, ...withoutPending } = repository;
		expect(
			() =>
				new CertificateManager({
					hostname: "mx.dane.example",
					directoryUrl: "https://127.0.0.1:1/directory",
					store: withoutPending,
					onCertificate: () => {},
					beforeActivate: async () => {},
				}),
		).toThrow("pending certificate storage");
	});
});
