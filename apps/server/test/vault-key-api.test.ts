import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { EncryptedVaultObject, VaultRegistration, WrappedKeyEnvelope } from "@rabbitmail/protocol";
import { MemoryBlobStore } from "@rabbitmail/storage";
import {
	addPasskey,
	answerKeyChallenge,
	createStandardVault,
	newPasskeySalt,
	removePasskey,
	unlockVaultWithPasskey,
	createVault,
	decryptVaultObject,
	encryptVaultObject,
	rotateVault,
	unlockVault,
} from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";

const allowedOrigin = "https://mail.example.com";
const password = "private master password";

describe("vault key replacement", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let vaultKeys: VaultKeyRepository;
	let app: ReturnType<typeof createServerApp>;
	let account: Account;
	let cookie: string;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultKeys,
				vaultObjects: new VaultObjectRepository(database),
				encryptedMessages: new EncryptedMessageStore(new MemoryBlobStore()),
			},
		);
		account = await accounts.create({
			email: "private@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault(password)).registration,
		});
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown, session = cookie) => {
		const response = await app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: session, ...(body !== undefined && { "Content-Type": "application/json" }) },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
		return { status: response.status, body: (await response.json()) as T, cookie: response.headers.get("Set-Cookie") };
	};

	const upload = (object: EncryptedVaultObject, session = cookie) => call<{ record: { id: string } }>("POST", "/api/v1/vault/objects", { object }, session);

	async function proof(registration: VaultRegistration) {
		const vault = await unlockVault(registration, password);
		const { body } = await call<{ challenge: WrappedKeyEnvelope }>("POST", "/api/v1/auth/key-replacement/challenge");
		return answerKeyChallenge(vault, body.challenge, account.id);
	}

	test("replaces the key, keeps old mail readable, re-encrypts it and retires the old key", async () => {
		const original = account.vaultRegistration;
		const descriptor = { accountId: `native:${account.id}`, objectId: "message-1", purpose: "message" as const };
		const plaintext = new TextEncoder().encode("Subject: Old\r\n\r\nold mail\r\n");
		const stored = await upload(await encryptVaultObject(original, descriptor, plaintext));
		expect(stored.status).toBe(200);

		const vault = await unlockVault(original, password);
		const rotated = (await rotateVault(vault, password)).registration;
		const { previousKeys: _previous, ...withoutPrevious } = rotated;

		expect((await call("PUT", "/api/v1/auth/key-replacement", { answer: await proof(original), vaultRegistration: withoutPrevious })).status).toBe(400);
		expect((await call("PUT", "/api/v1/auth/key-replacement", { answer: "A".repeat(43), vaultRegistration: rotated })).status).toBe(403);

		const answer = await proof(original);
		const replaced = await call<{ account: { vaultRegistration: VaultRegistration } }>("PUT", "/api/v1/auth/key-replacement", {
			answer,
			vaultRegistration: rotated,
		});
		expect(replaced.status).toBe(200);
		expect(replaced.body.account.vaultRegistration.keyId).toBe(rotated.keyId);
		expect((await call("PUT", "/api/v1/auth/key-replacement", { answer, vaultRegistration: rotated })).status).toBe(401);

		cookie = replaced.cookie!.split(";")[0]!;
		const status = await call<{ keyId: string; previousKeys: Array<{ keyId: string; objects: number }> }>("GET", "/api/v1/auth/key-replacement");
		expect(status.body).toEqual({ keyId: rotated.keyId, previousKeys: [{ keyId: original.keyId, objects: 1 }] });

		expect((await upload(await encryptVaultObject(original, { ...descriptor, objectId: "late" }, plaintext))).status).toBe(409);
		expect((await call("DELETE", `/api/v1/auth/key-replacement/previous/${original.keyId}`)).status).toBe(409);

		const pending = await call<{ records: Array<{ id: string; keyId: string }> }>(
			"GET",
			`/api/v1/vault/objects?key=${encodeURIComponent(original.keyId)}&limit=50`,
		);
		expect(pending.body.records.map((record) => record.id)).toEqual([stored.body.record.id]);

		const current = await unlockVault(rotated, password);
		const fetched = await call<{ object: EncryptedVaultObject }>("GET", `/api/v1/vault/objects/${stored.body.record.id}`);
		const reencrypted = await encryptVaultObject(rotated, descriptor, await decryptVaultObject(current, fetched.body.object));
		expect((await upload(reencrypted)).body.record.id).toBe(stored.body.record.id);
		expect((await call<{ records: unknown[] }>("GET", `/api/v1/vault/objects?key=${encodeURIComponent(original.keyId)}&limit=50`)).body.records).toEqual([]);

		const retired = await call<{ account: { vaultRegistration: VaultRegistration } }>("DELETE", `/api/v1/auth/key-replacement/previous/${original.keyId}`);
		expect(retired.status).toBe(200);
		expect(retired.body.account.vaultRegistration.previousKeys).toBeUndefined();
		const reopened = await call<{ object: EncryptedVaultObject }>("GET", `/api/v1/vault/objects/${stored.body.record.id}`);
		expect(await decryptVaultObject(await unlockVault(retired.body.account.vaultRegistration, password), reopened.body.object)).toEqual(plaintext);
	});

	test("refuses a registration that drops a key stored mail uses or that changes earlier keys during a password change", async () => {
		const original = account.vaultRegistration;
		const first = (await rotateVault(await unlockVault(original, password), password)).registration;
		await call("PUT", "/api/v1/auth/key-replacement", { answer: await proof(original), vaultRegistration: first });
		account = (await accounts.findById(account.id))!;
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		await upload(await encryptVaultObject(first, { accountId: "x", objectId: "one", purpose: "message" }, new Uint8Array([1])));

		const second = (await rotateVault(await unlockVault(first, password), password)).registration;
		const dropped = { ...second, previousKeys: second.previousKeys!.filter((key) => key.keyId !== first.keyId) };
		expect(
			(await call<{ error: string }>("PUT", "/api/v1/auth/key-replacement", { answer: await proof(first), vaultRegistration: dropped })).body.error,
		).toContain("every key");
		expect((await call("PUT", "/api/v1/auth/vault-registration", { vaultRegistration: { ...first, previousKeys: undefined } })).status).toBe(400);
	});

	test("stores passkeys in the registration and drops them when the key is replaced", async () => {
		const prfOutput = crypto.getRandomValues(new Uint8Array(32));
		const credentialId = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
		const withPasskey = await addPasskey(account.vaultRegistration, password, { label: "Laptop", credentialId, salt: newPasskeySalt(), prfOutput });
		const added = await call<{ account: { vaultRegistration: VaultRegistration } }>("PUT", "/api/v1/auth/vault-registration", {
			vaultRegistration: withPasskey,
		});
		expect(added.status).toBe(200);
		expect(added.body.account.vaultRegistration.passkeys?.map((passkey) => passkey.label)).toEqual(["Laptop"]);
		expect((await unlockVaultWithPasskey(added.body.account.vaultRegistration, credentialId, prfOutput)).keyId).toBe(account.vaultRegistration.keyId);

		const removed = await call<{ account: { vaultRegistration: VaultRegistration } }>("PUT", "/api/v1/auth/vault-registration", {
			vaultRegistration: removePasskey(added.body.account.vaultRegistration, withPasskey.passkeys![0]!.id),
		});
		expect(removed.status).toBe(200);
		expect(removed.body.account.vaultRegistration.passkeys).toBeUndefined();

		await call("PUT", "/api/v1/auth/vault-registration", { vaultRegistration: withPasskey });
		const rotated = (await rotateVault(await unlockVault(withPasskey, password), password)).registration;
		expect(rotated.passkeys).toBeUndefined();
		expect((await call("PUT", "/api/v1/auth/key-replacement", { answer: await proof(withPasskey), vaultRegistration: rotated })).status).toBe(200);
		expect((await accounts.findById(account.id))!.vaultRegistration.passkeys).toBeUndefined();
	});

	test("is only for zero-access mailboxes and needs a signed-in client", async () => {
		const standard = await createStandardVault();
		const other = await accounts.create({
			email: "standard@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standard.registration,
		});
		await vaultKeys.store(other.id, other.vaultRegistration, standard.vaultKey);
		const otherCookie = `rabbitmail_session=${(await sessions.create(other.id)).token}`;

		expect((await call("POST", "/api/v1/auth/key-replacement/challenge", undefined, otherCookie)).status).toBe(409);
		expect((await call("GET", "/api/v1/auth/key-replacement", undefined, otherCookie)).status).toBe(409);
		const signIn = await call<{ vaultKey: string }>("GET", "/api/v1/auth/vault-key", undefined, otherCookie);
		expect({ status: signIn.status, vaultKey: signIn.body.vaultKey }).toEqual({ status: 200, vaultKey: standard.vaultKey });
		expect((await call("GET", "/api/v1/auth/key-replacement", undefined, "rabbitmail_session=nope")).status).toBe(401);
		expect((await call("DELETE", "/api/v1/auth/key-replacement/previous/unknown")).status).toBe(404);
	});
});
