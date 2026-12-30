import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	ApiError,
	UNREACHABLE,
	UnreachableError,
	currentAccount,
	getVaultObject,
	hasStoredVaultObject,
	isOffline,
	onConnectionChange,
	reachAccount,
	saveDraft,
	sendQueuedMail,
	setOffline,
	useOfflineSource,
	type OfflineSource,
	type ServerAccount,
} from "../src/api.ts";
import { sessionSlot } from "../src/native.ts";
import { applyQueued, newChangeId, parseQueued, queuedMessageIds, sortQueued, waitingText, type QueuedChange } from "../src/offline-queue.ts";
import {
	OfflineCopy,
	destroyOfflineCopy,
	keepOffline,
	loadOfflineAccount,
	offlineKept,
	offlineMessages,
	saveOfflineAccount,
	setOfflineMessages,
} from "../src/offline.ts";

class FakeRequest {
	result: unknown;
	error: unknown = null;
	onsuccess: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onupgradeneeded: (() => void) | null = null;

	settle(result: unknown): void {
		this.result = result;
		queueMicrotask(() => this.onsuccess?.());
	}
}

class FakeStore {
	constructor(
		readonly rows: Map<string, unknown>,
		readonly transaction: FakeTransaction,
	) {}

	#run(work: () => unknown): FakeRequest {
		const request = new FakeRequest();
		this.transaction.pending += 1;
		queueMicrotask(() => {
			request.settle(work());
			this.transaction.finish();
		});
		return request;
	}

	get(name: string): FakeRequest {
		return this.#run(() => this.rows.get(name));
	}

	put(value: unknown, name: string): FakeRequest {
		return this.#run(() => void this.rows.set(name, value));
	}

	delete(name: string): FakeRequest {
		return this.#run(() => void this.rows.delete(name));
	}

	clear(): FakeRequest {
		return this.#run(() => this.rows.clear());
	}

	getAll(): FakeRequest {
		return this.#run(() => [...this.rows.values()]);
	}

	getAllKeys(): FakeRequest {
		return this.#run(() => [...this.rows.keys()]);
	}
}

class FakeTransaction {
	pending = 0;
	error: unknown = null;
	oncomplete: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onabort: (() => void) | null = null;

	constructor(readonly stores: Map<string, Map<string, unknown>>) {}

	objectStore(name: string): FakeStore {
		return new FakeStore(this.stores.get(name)!, this);
	}

	finish(): void {
		this.pending -= 1;

		if (this.pending === 0) {
			queueMicrotask(() => queueMicrotask(() => this.oncomplete?.()));
		}
	}
}

class FakeDatabase {
	constructor(readonly stores: Map<string, Map<string, unknown>>) {}

	createObjectStore(name: string): void {
		this.stores.set(name, new Map());
	}

	transaction(): FakeTransaction {
		return new FakeTransaction(this.stores);
	}

	close(): void {
		return;
	}
}

const databases = new Map<string, Map<string, Map<string, unknown>>>();
const preferences = new Map<string, string>();
const scope = globalThis as unknown as { indexedDB?: unknown; localStorage?: unknown; fetch: typeof fetch };
const realFetch = scope.fetch;

beforeEach(() => {
	databases.clear();
	preferences.clear();
	scope.indexedDB = {
		open(name: string) {
			const request = new FakeRequest();
			queueMicrotask(() => {
				const known = databases.get(name);
				const stores = known ?? new Map<string, Map<string, unknown>>();
				request.result = new FakeDatabase(stores);

				if (!known) {
					databases.set(name, stores);
					request.onupgradeneeded?.();
				}

				request.onsuccess?.();
			});
			return request;
		},
		deleteDatabase(name: string) {
			const request = new FakeRequest();
			databases.delete(name);
			request.settle(undefined);
			return request;
		},
	};
	scope.localStorage = {
		getItem: (name: string) => preferences.get(name) ?? null,
		setItem: (name: string, value: string) => void preferences.set(name, value),
		removeItem: (name: string) => void preferences.delete(name),
	};
});

afterEach(() => {
	useOfflineSource(null);
	setOffline(false);
	scope.fetch = realFetch;
	delete scope.indexedDB;
	delete scope.localStorage;
});

const SERVER = "https://mail.example.com";
const ACCOUNT = "3b0f6d0e-58a5-4f0e-9c5f-0d6b3a1e7c11";

function aesKey(): Promise<CryptoKey> {
	return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function source(keyId = "key-1") {
	return { serverUrl: SERVER, slot: sessionSlot(), accountId: ACCOUNT, keyId };
}

function rows(store: string): Map<string, unknown> {
	return databases.get(`rabbitmail-offline-${ACCOUNT}`)!.get(store)!;
}

function account(mode: "standard" | "zero-access" = "standard"): ServerAccount {
	return { id: ACCOUNT, email: "ana@example.com", mode, vaultRegistration: { keyId: "key-1" } } as unknown as ServerAccount;
}

describe("the copy of a mailbox kept on the device", () => {
	test("a response is sealed on disk and read back", async () => {
		const copy = (await OfflineCopy.open(source(), await aesKey(), await aesKey()))!;
		const path = "/api/v1/mailbox/page?folder=Invoices%202026";
		await copy.put(path, JSON.stringify({ messages: [{ id: "m1", subject: "Rent" }] }));

		expect(await copy.has(path)).toBe(true);
		expect(await copy.get(path)).toEqual({ messages: [{ id: "m1", subject: "Rent" }] });
		expect(await copy.has("/api/v1/mailbox/page?folder=Other")).toBe(false);
		expect(await copy.get("/api/v1/mailbox/page?folder=Other")).toBeUndefined();
		expect(copy.bytes).toBeGreaterThan(0);

		const [name] = [...rows("responses").keys()];
		const sealed = rows("responses").get(name!) as { iv: Uint8Array; data: ArrayBuffer };
		const onDisk = new TextDecoder().decode(sealed.data);
		expect(name).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		expect(name).not.toContain("Invoices");
		expect(onDisk).not.toContain("Rent");
		expect(onDisk).not.toContain("Invoices");
		expect(JSON.stringify(rows("index").get(name!))).not.toContain("Invoices");
		copy.close();
	});

	test("it opens again with the same keys and reads nothing with other keys", async () => {
		const key = await aesKey();
		const names = await aesKey();
		const first = (await OfflineCopy.open(source(), key, names))!;
		await first.put("/api/v1/labels", JSON.stringify({ labels: ["work"] }));
		first.close();

		const again = (await OfflineCopy.open(source(), key, names))!;
		expect(await again.get("/api/v1/labels")).toEqual({ labels: ["work"] });
		again.close();

		const otherKey = (await OfflineCopy.open(source(), await aesKey(), names))!;
		expect(await otherKey.has("/api/v1/labels")).toBe(true);
		expect(await otherKey.get("/api/v1/labels")).toBeUndefined();
		otherKey.close();

		const otherNames = (await OfflineCopy.open(source(), key, await aesKey()))!;
		expect(await otherNames.has("/api/v1/labels")).toBe(false);
		otherNames.close();
	});

	test("a copy made under a replaced vault key is cleared", async () => {
		const key = await aesKey();
		const names = await aesKey();
		const before = (await OfflineCopy.open(source("key-1"), key, names))!;
		await before.put("/api/v1/labels", JSON.stringify({ labels: [] }));
		before.close();
		expect(rows("responses").size).toBe(1);

		const after = (await OfflineCopy.open(source("key-2"), key, names))!;
		expect(rows("responses").size).toBe(0);
		expect(rows("index").size).toBe(0);
		expect(after.bytes).toBe(0);
		after.close();
	});

	test("entries are replaced, removed and ignored after closing", async () => {
		const copy = (await OfflineCopy.open(source(), await aesKey(), await aesKey()))!;
		await copy.put("/api/v1/contacts", JSON.stringify({ contacts: [1] }));
		const size = copy.bytes;
		await copy.put("/api/v1/contacts", JSON.stringify({ contacts: [2] }));
		expect(copy.bytes).toBe(size);
		expect(await copy.get("/api/v1/contacts")).toEqual({ contacts: [2] });
		expect(rows("responses").size).toBe(1);

		await copy.remove("/api/v1/contacts");
		expect(await copy.has("/api/v1/contacts")).toBe(false);
		expect(copy.bytes).toBe(0);
		expect(rows("responses").size).toBe(0);

		copy.close();
		await copy.put("/api/v1/contacts", "{}");
		expect(await copy.has("/api/v1/contacts")).toBe(false);
		expect(rows("responses").size).toBe(0);
	});

	test("entries that are not messages are dropped after sixty days without use", async () => {
		const key = await aesKey();
		const names = await aesKey();
		const copy = (await OfflineCopy.open(source(), key, names))!;
		await copy.put("/api/v1/labels", "{}");
		await copy.put("/api/v1/vault/objects/abc", "{}");
		copy.close();

		for (const entry of rows("index").values() as IterableIterator<{ at: number }>) {
			entry.at = Date.now() - 61 * 24 * 60 * 60 * 1000;
		}

		const later = (await OfflineCopy.open(source(), key, names))!;
		expect(await later.has("/api/v1/labels")).toBe(false);
		expect(await later.has("/api/v1/vault/objects/abc")).toBe(true);
		later.close();
	});

	test("the setting is off in a browser until it is turned on", () => {
		expect(offlineKept(ACCOUNT)).toBe(false);
		keepOffline(ACCOUNT, true);
		expect(offlineKept(ACCOUNT)).toBe(true);
		keepOffline(ACCOUNT, false);
		expect(offlineKept(ACCOUNT)).toBe(false);

		expect(offlineMessages(ACCOUNT)).toBe(1000);
		setOfflineMessages(ACCOUNT, 200);
		expect(offlineMessages(ACCOUNT)).toBe(200);
		setOfflineMessages(ACCOUNT, 123);
		expect(offlineMessages(ACCOUNT)).toBe(200);
	});

	test("the account record is sealed with a key that cannot leave the browser", async () => {
		keepOffline(ACCOUNT, true);
		expect(await saveOfflineAccount(SERVER, "", { account: account(), vaultKey: "the vault key" })).toBe(true);

		const sealed = rows("account").get("account") as { data: ArrayBuffer };
		const onDisk = new TextDecoder().decode(sealed.data);
		expect(onDisk).not.toContain("the vault key");
		expect(onDisk).not.toContain("ana@example.com");
		expect((rows("device").get("key") as CryptoKey).extractable).toBe(false);

		expect(await loadOfflineAccount(SERVER, "", ACCOUNT)).toEqual({ account: account(), vaultKey: "the vault key" });

		rows("device").set("key", await aesKey());
		expect(await loadOfflineAccount(SERVER, "", ACCOUNT)).toBeNull();
	});

	test("the account record is not read with the setting off and is gone after it is destroyed", async () => {
		keepOffline(ACCOUNT, true);
		await saveOfflineAccount(SERVER, "", { account: account("zero-access") });
		expect(await loadOfflineAccount(SERVER, "", ACCOUNT)).toEqual({ account: account("zero-access") });

		keepOffline(ACCOUNT, false);
		expect(await loadOfflineAccount(SERVER, "", ACCOUNT)).toBeNull();

		keepOffline(ACCOUNT, true);
		await destroyOfflineCopy(SERVER, "", ACCOUNT);
		expect(databases.has(`rabbitmail-offline-${ACCOUNT}`)).toBe(false);
		expect(offlineKept(ACCOUNT)).toBe(false);
		expect(preferences.has(`rabbitmail.offline.${ACCOUNT}`)).toBe(false);
		expect(await loadOfflineAccount(SERVER, "", ACCOUNT)).toBeNull();

		keepOffline(ACCOUNT, false);
		await destroyOfflineCopy(SERVER, "", ACCOUNT);
		expect(preferences.get(`rabbitmail.offline.${ACCOUNT}`)).toBe("off");
	});
});

function memorySource(): OfflineSource & { stored: Map<string, string> } {
	const stored = new Map<string, string>();
	return {
		serverUrl: SERVER,
		slot: sessionSlot(),
		stored,
		has: async (path) => stored.has(path),
		get: async (path) => (stored.has(path) ? JSON.parse(stored.get(path)!) : undefined),
		put: async (path, text) => void stored.set(path, text),
		remove: async (path) => void stored.delete(path),
	};
}

function answer(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("requests while RabbitMail Server cannot be reached", () => {
	test("a kept answer is served, and the connection is marked offline and online again", async () => {
		const kept = memorySource();
		const changes: boolean[] = [];
		useOfflineSource(kept);
		onConnectionChange(() => changes.push(isOffline()));
		const calls: string[] = [];
		let reply: () => Promise<Response> = async () => answer(200, { record: { id: "m1" }, object: { v: 1 } });
		scope.fetch = (async (url: string) => {
			calls.push(String(url));
			return reply();
		}) as unknown as typeof fetch;

		expect(await getVaultObject(SERVER, "m1")).toEqual({ record: { id: "m1" }, object: { v: 1 } } as never);
		await Promise.resolve();
		expect(await hasStoredVaultObject(SERVER, "m1")).toBe(true);
		expect(isOffline()).toBe(false);

		reply = async () => {
			throw new TypeError("Failed to fetch");
		};
		expect(await getVaultObject(SERVER, "m1")).toEqual({ record: { id: "m1" }, object: { v: 1 } } as never);
		expect(isOffline()).toBe(true);

		const before = calls.length;
		expect(await getVaultObject(SERVER, "m1")).toEqual({ record: { id: "m1" }, object: { v: 1 } } as never);
		expect(calls.length).toBe(before);

		await expect(getVaultObject(SERVER, "m2")).rejects.toThrow(UNREACHABLE);
		await expect(saveDraft(SERVER, { subject: "Later" })).rejects.toThrow(UNREACHABLE);
		expect([...kept.stored.keys()]).toEqual(["/api/v1/vault/objects/m1"]);

		reply = async () => answer(200, { record: { id: "m2" }, object: { v: 2 } });
		expect(await getVaultObject(SERVER, "m2")).toEqual({ record: { id: "m2" }, object: { v: 2 } } as never);
		expect(isOffline()).toBe(false);
		expect(changes).toEqual([true, false]);
	});

	test("a gateway error counts as unreachable and other errors do not", async () => {
		const kept = memorySource();
		kept.stored.set("/api/v1/vault/objects/m1", JSON.stringify({ record: { id: "m1" }, object: { v: 1 } }));
		useOfflineSource(kept);

		for (const status of [502, 503, 504]) {
			setOffline(false);
			scope.fetch = (async () => answer(status, { error: "Bad gateway" })) as unknown as typeof fetch;
			expect(await getVaultObject(SERVER, "m1")).toEqual({ record: { id: "m1" }, object: { v: 1 } } as never);
			expect(isOffline()).toBe(true);
		}

		setOffline(false);
		scope.fetch = (async () => answer(500, { error: "Something broke" })) as unknown as typeof fetch;
		await expect(getVaultObject(SERVER, "m1")).rejects.toThrow("Something broke");
		expect(isOffline()).toBe(false);
		expect(kept.stored.size).toBe(1);
	});

	test("one failed request leaves the connection online while the server still answers", async () => {
		const kept = memorySource();
		kept.stored.set("/api/v1/vault/objects/m1", JSON.stringify({ record: { id: "m1" }, object: { v: 1 } }));
		useOfflineSource(kept);
		const changes: boolean[] = [];
		onConnectionChange(() => changes.push(isOffline()));
		let probes = 0;
		let reply: () => Promise<Response> = async () => {
			throw new TypeError("Failed to fetch");
		};
		scope.fetch = (async (url: string) => {
			if (String(url).endsWith("/health")) {
				probes += 1;
				return answer(200, { status: "ok" });
			}

			return reply();
		}) as unknown as typeof fetch;

		expect(await getVaultObject(SERVER, "m1")).toEqual({ record: { id: "m1" }, object: { v: 1 } } as never);
		await expect(getVaultObject(SERVER, "m2")).rejects.toThrow(UNREACHABLE);
		await expect(saveDraft(SERVER, { subject: "Later" })).rejects.toThrow(UNREACHABLE);
		expect(isOffline()).toBe(false);
		expect(probes).toBe(1);

		reply = async () => answer(503, { error: "Calendar sync failed" });
		expect(await getVaultObject(SERVER, "m1")).toEqual({ record: { id: "m1" }, object: { v: 1 } } as never);
		await expect(getVaultObject(SERVER, "m2")).rejects.toThrow("Calendar sync failed");
		expect(isOffline()).toBe(false);
		expect(probes).toBe(1);
		expect(changes).toEqual([]);
	});

	test("requests that fail together ask the server once", async () => {
		const kept = memorySource();
		useOfflineSource(kept);
		let probes = 0;
		scope.fetch = (async (url: string) => {
			if (String(url).endsWith("/health")) {
				probes += 1;
				await new Promise((resolve) => setTimeout(resolve, 5));
				return answer(502, { error: "Bad gateway" });
			}

			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;

		const results = await Promise.allSettled(["m1", "m2", "m3", "m4"].map((id) => getVaultObject(SERVER, id)));
		expect(results.every((result) => result.status === "rejected")).toBe(true);
		expect(isOffline()).toBe(true);
		expect(probes).toBe(1);
	});

	test("a connection that keeps dropping does not flip back and forth", async () => {
		const kept = memorySource();
		useOfflineSource(kept);
		const changes: boolean[] = [];
		onConnectionChange(() => changes.push(isOffline()));
		let down = true;
		scope.fetch = (async () => {
			if (down) {
				throw new TypeError("Failed to fetch");
			}

			return answer(200, { record: { id: "m1" }, object: { v: 1 } });
		}) as unknown as typeof fetch;

		await expect(getVaultObject(SERVER, "m2")).rejects.toThrow(UNREACHABLE);
		down = false;
		await getVaultObject(SERVER, "m1");
		expect(changes).toEqual([true, false]);

		down = true;
		await expect(getVaultObject(SERVER, "m2")).rejects.toThrow(UNREACHABLE);
		down = false;
		await getVaultObject(SERVER, "m3");
		await getVaultObject(SERVER, "m4");
		expect(isOffline()).toBe(true);
		expect(changes).toEqual([true, false, true]);

		setOffline(false);
		expect(changes).toEqual([true, false, true, false]);
	});

	test("a kept message is read without asking the server, and a removed one is forgotten", async () => {
		const kept = memorySource();
		kept.stored.set("/api/v1/vault/objects/m1", JSON.stringify({ record: { id: "m1" }, object: { v: 1 } }));
		useOfflineSource(kept);
		let calls = 0;
		scope.fetch = (async () => {
			calls += 1;
			return answer(404, { error: "Vault object not found" });
		}) as unknown as typeof fetch;

		expect(await getVaultObject(SERVER, "m1", true)).toEqual({ record: { id: "m1" }, object: { v: 1 } } as never);
		expect(calls).toBe(0);

		await expect(getVaultObject(SERVER, "m1")).rejects.toBeInstanceOf(ApiError);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(calls).toBe(1);
		expect(kept.stored.size).toBe(0);
		expect(isOffline()).toBe(false);
	});

	test("answers outside the mailbox are never kept", async () => {
		const kept = memorySource();
		useOfflineSource(kept);
		scope.fetch = (async () => answer(200, { account: { id: ACCOUNT } })) as unknown as typeof fetch;
		expect(await currentAccount(SERVER)).toEqual({ id: ACCOUNT } as never);
		await Promise.resolve();
		expect(kept.stored.size).toBe(0);
	});

	test("an answer that arrived broken is not kept", async () => {
		const kept = memorySource();
		useOfflineSource(kept);
		scope.fetch = (async () => new Response('{"record":{"id":"m1"},"obj', { status: 200 })) as unknown as typeof fetch;
		await getVaultObject(SERVER, "m1");
		await Promise.resolve();
		expect(kept.stored.size).toBe(0);
	});

	test("another server or mailbox does not use the copy", async () => {
		const kept = memorySource();
		kept.stored.set("/api/v1/vault/objects/m1", JSON.stringify({ record: { id: "m1" }, object: { v: 1 } }));
		useOfflineSource(kept);
		scope.fetch = (async () => {
			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;

		await expect(getVaultObject("https://other.example.com", "m1")).rejects.toThrow("Failed to fetch");
		expect(await hasStoredVaultObject("https://other.example.com", "m1")).toBe(false);
		expect(isOffline()).toBe(false);
	});

	test("the start of the app tells an ended session from a server that is away", async () => {
		scope.fetch = (async () => answer(200, { account: { id: ACCOUNT } })) as unknown as typeof fetch;
		expect(await reachAccount(SERVER, 1000)).toEqual({ id: ACCOUNT } as never);

		scope.fetch = (async () => answer(401, { error: "Sign in again" })) as unknown as typeof fetch;
		expect(await reachAccount(SERVER, 1000)).toBeNull();

		scope.fetch = (async () => answer(503, { error: "Unavailable" })) as unknown as typeof fetch;
		await expect(reachAccount(SERVER, 1000)).rejects.toBeInstanceOf(UnreachableError);

		scope.fetch = (async () => {
			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;
		await expect(reachAccount(SERVER, 1000)).rejects.toBeInstanceOf(UnreachableError);

		scope.fetch = (async () => answer(500, { error: "Something broke" })) as unknown as typeof fetch;
		await expect(reachAccount(SERVER, 1000)).rejects.toThrow("Something broke");
	});
});

describe("changes made while RabbitMail Server cannot be reached", () => {
	const view = { unread: true, starred: false, folder: "inbox", labels: ["work"] };
	const folderId = (name: string) => (name === "Archive" ? "archive" : `custom:${name}`);

	test("they are shown on top of the kept copy in the order they were made", () => {
		const queue: QueuedChange[] = [
			{ kind: "flags", id: newChangeId(1), scope: "mailbox", ids: ["m1", "m2"], add: ["\\Seen"], remove: [] },
			{ kind: "flags", id: newChangeId(2), scope: "mailbox", ids: ["m1"], add: ["\\Flagged", "urgent"], remove: ["work"] },
			{ kind: "move", id: newChangeId(3), scope: "mailbox", ids: ["m1"], folder: "Archive" },
			{ kind: "flags", id: newChangeId(4), scope: "mailbox", ids: ["m2"], add: [], remove: ["\\Seen"] },
			{ kind: "move", id: newChangeId(5), scope: "mailbox", ids: ["m2"], folder: "Invoices" },
			{ kind: "send", id: newChangeId(6), key: "k", message: {}, to: ["a@example.com"], subject: "Hi", editable: true },
		];

		expect(applyQueued("m1", view, queue, folderId)).toEqual({ unread: false, starred: true, folder: "archive", labels: ["urgent"] });
		expect(applyQueued("m2", view, queue, folderId)).toEqual({ unread: true, starred: false, folder: "custom:Invoices", labels: ["work"] });
		expect(applyQueued("m3", view, queue, folderId)).toEqual(view);
		expect([...queuedMessageIds(queue)].sort()).toEqual(["m1", "m2"]);
		expect(view).toEqual({ unread: true, starred: false, folder: "inbox", labels: ["work"] });
	});

	test("their ids keep the order in which they were made", () => {
		const ids = [newChangeId(1000), newChangeId(1000), newChangeId(999), newChangeId(2000)];
		const changes = ids.map((id): QueuedChange => ({ kind: "move", id, scope: "mailbox", ids: ["m"], folder: "Archive" }));
		expect(sortQueued([...changes].reverse()).map((change) => change.id)).toEqual([ids[2]!, ids[0]!, ids[1]!, ids[3]!]);
	});

	test("a stored change is checked before it is used", () => {
		const id = newChangeId();
		const send = {
			kind: "send",
			id,
			key: "key-1",
			message: { to: ["a@example.com"] },
			to: ["a@example.com"],
			subject: "Hi",
			editable: true,
			failed: "Too large",
		};
		expect(parseQueued(JSON.parse(JSON.stringify(send)))).toEqual(send as QueuedChange);
		expect(parseQueued({ kind: "flags", id, ids: ["m1"], add: ["\\Seen"], remove: [] })).toEqual({
			kind: "flags",
			id,
			scope: "mailbox",
			ids: ["m1"],
			add: ["\\Seen"],
			remove: [],
		});
		expect(parseQueued({ kind: "draft", id, compose: "c1", draft: { subject: "Later" } })).toEqual({
			kind: "draft",
			id,
			compose: "c1",
			draft: { subject: "Later" },
		});

		for (const broken of [
			null,
			"text",
			{ kind: "flags", id: "1", ids: ["m1"], add: [], remove: [] },
			{ kind: "flags", id, ids: [], add: [], remove: [] },
			{ kind: "flags", id, ids: ["m1"], add: [7], remove: [] },
			{ kind: "move", id, ids: ["m1"], folder: "" },
			{ kind: "send", id, key: "has space", message: {}, to: ["a@example.com"] },
			{ kind: "send", id, key: "k", message: [], to: ["a@example.com"] },
			{ kind: "draft", id, compose: "", draft: {} },
			{ kind: "delete", id, ids: ["m1"] },
		]) {
			expect(parseQueued(broken)).toBeNull();
		}
	});

	test("what waits is told in words", () => {
		const move: QueuedChange = { kind: "move", id: newChangeId(), scope: "mailbox", ids: ["m"], folder: "Archive" };
		const send: QueuedChange = { kind: "send", id: newChangeId(), key: "k", message: {}, to: ["a@example.com"], subject: "Hi", editable: true };
		const draft: QueuedChange = { kind: "draft", id: newChangeId(), compose: "c", draft: {} };
		expect(waitingText([])).toBe("");
		expect(waitingText([move])).toBe("1 change to your mail waits for the server");
		expect(waitingText([send, send, move])).toBe("2 messages to send and 1 change to your mail wait for the server");
		expect(waitingText([send, draft, move, move])).toBe("1 message to send, 1 draft to save and 2 changes to your mail wait for the server");
		expect(waitingText([{ ...send, failed: "Too large" } as QueuedChange])).toBe("");
	});

	test("they are kept sealed next to the copy and survive closing it", async () => {
		const key = await aesKey();
		const names = await aesKey();
		const copy = (await OfflineCopy.open(source(), key, names))!;
		const first: QueuedChange = {
			kind: "send",
			id: newChangeId(),
			key: "k1",
			message: { text: "Secret plan" },
			to: ["a@example.com"],
			subject: "Plan",
			editable: true,
		};
		const second: QueuedChange = { kind: "move", id: newChangeId(), scope: "mailbox", ids: ["m1"], folder: "Archive" };
		await copy.queue(first.id, JSON.stringify(first));
		await copy.queue(second.id, JSON.stringify(second));
		await copy.put("/api/v1/labels", "{}");

		const sealed = rows("account").get(`queue:${first.id}`) as { data: ArrayBuffer };
		expect(new TextDecoder().decode(sealed.data)).not.toContain("Secret plan");
		copy.close();

		const again = (await OfflineCopy.open(source(), key, names))!;
		expect(sortQueued((await again.queued()).map(parseQueued).filter((change) => change !== null))).toEqual([first, second]);
		await again.unqueue(first.id);
		await again.queue(second.id, JSON.stringify({ ...second, folder: "Trash" }));
		expect((await again.queued()).map(parseQueued)).toEqual([{ ...second, folder: "Trash" }]);
		again.close();

		const otherKey = (await OfflineCopy.open(source(), await aesKey(), names))!;
		expect(await otherKey.queued()).toEqual([]);
		expect([...rows("account").keys()].filter((name) => name.startsWith("queue:"))).toEqual([]);
		otherKey.close();
	});

	test("a message is sent with its key and counts as sent when the server already has it", async () => {
		const seen: Array<string | null> = [];
		let reply = () => answer(202, { result: { messageId: "<m@example.com>", accepted: ["a@example.com"], rejected: [], archived: true } });
		scope.fetch = (async (_url: string, options: RequestInit) => {
			seen.push(new Headers(options.headers).get("Idempotency-Key"));
			return reply();
		}) as unknown as typeof fetch;
		const message = { to: ["a@example.com"], subject: "Hi", text: "Hello" };

		expect((await sendQueuedMail(SERVER, message, "key-1"))?.messageId).toBe("<m@example.com>");
		expect(seen).toEqual(["key-1"]);

		reply = () => answer(409, { error: "This message was already sent", alreadySent: true });
		expect(await sendQueuedMail(SERVER, message, "key-1")).toBeNull();

		reply = () => answer(409, { error: "This message is still being sent" });
		await expect(sendQueuedMail(SERVER, message, "key-1")).rejects.toBeInstanceOf(ApiError);

		reply = () => answer(422, { error: "The message is too large" });
		await expect(sendQueuedMail(SERVER, message, "key-1")).rejects.toThrow("The message is too large");
	});
});
