import { beforeEach, describe, expect, test } from "bun:test";

class MemoryStorage {
	#items = new Map<string, string>();

	getItem(key: string): string | null {
		return this.#items.get(key) ?? null;
	}

	setItem(key: string, value: string): void {
		this.#items.set(key, value);
	}

	removeItem(key: string): void {
		this.#items.delete(key);
	}

	clear(): void {
		this.#items.clear();
	}
}

Object.assign(globalThis, { localStorage: new MemoryStorage(), sessionStorage: new MemoryStorage() });

const {
	activeMailboxSlot,
	addingMailbox,
	forgetMailbox,
	mailboxInitials,
	moveMailbox,
	newMailboxSlot,
	rememberMailbox,
	savedMailboxes,
	selectMailbox,
	startAddingMailbox,
} = await import("../src/mailboxes.ts");

const server = "https://mail.example.com";

describe("saved mailboxes", () => {
	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
	});

	test("keeps the first mailbox in the default slot and adds others in new slots", () => {
		rememberMailbox({ slot: "", serverUrl: server, email: "ziga@zajc.email", accountId: "a1" });
		const slot = newMailboxSlot();
		rememberMailbox({ slot, serverUrl: server, email: "info@passky.org", accountId: "a2" });

		expect(slot).toMatch(/^[a-z0-9]{12}$/u);
		expect(savedMailboxes().map((mailbox) => mailbox.email)).toEqual(["ziga@zajc.email", "info@passky.org"]);
		expect(activeMailboxSlot()).toBe("");

		selectMailbox(slot);
		expect(activeMailboxSlot()).toBe(slot);
	});

	test("replaces an older slot that held the same mailbox", () => {
		rememberMailbox({ slot: "", serverUrl: server, email: "info@passky.org", accountId: "a2" });
		const replaced = rememberMailbox({ slot: "k3x9q2m7a1", serverUrl: server, email: "info@passky.org", accountId: "a2" });

		expect(replaced.map((mailbox) => mailbox.slot)).toEqual([""]);
		expect(savedMailboxes().map((mailbox) => mailbox.slot)).toEqual(["k3x9q2m7a1"]);
	});

	test("opens a new slot while adding and returns to the previous one", () => {
		rememberMailbox({ slot: "", serverUrl: server, email: "ziga@zajc.email", accountId: "a1" });
		startAddingMailbox("");
		const adding = addingMailbox();

		expect(adding?.from).toBe("");
		expect(activeMailboxSlot()).toBe(adding?.slot ?? "missing");

		selectMailbox(adding!.from);
		expect(addingMailbox()).toBeNull();
		expect(activeMailboxSlot()).toBe("");
	});

	test("falls back to a remaining mailbox and ignores damaged entries", () => {
		localStorage.setItem(
			"rabbitmail.mailboxes",
			JSON.stringify([
				{ slot: "BAD SLOT", serverUrl: server, email: "x@example.com", accountId: "x" },
				{ slot: "", serverUrl: server, email: "ziga@zajc.email", accountId: "a1" },
				{ slot: "k3x9q2m7a1", serverUrl: server, email: "info@rabbit-company.com", accountId: "a3" },
			]),
		);
		selectMailbox("k3x9q2m7a1");

		expect(savedMailboxes()).toHaveLength(2);
		expect(forgetMailbox("k3x9q2m7a1").map((mailbox) => mailbox.email)).toEqual(["ziga@zajc.email"]);
		expect(activeMailboxSlot()).toBe("");
	});

	test("tells mailboxes with the same name apart by domain", () => {
		expect(mailboxInitials("info@rabbit-company.com")).toBe("IR");
		expect(mailboxInitials("info@passky.org")).toBe("IP");
	});

	test("moves a mailbox to another place in the bar and keeps it there", () => {
		rememberMailbox({ slot: "", serverUrl: server, email: "one@example.com", accountId: "a1" });
		const second = newMailboxSlot();
		rememberMailbox({ slot: second, serverUrl: server, email: "two@example.com", accountId: "a2" });
		const third = newMailboxSlot();
		rememberMailbox({ slot: third, serverUrl: server, email: "three@example.com", accountId: "a3", kind: "imap" });
		const order = () => savedMailboxes().map((mailbox) => mailbox.email);

		expect(moveMailbox(third, 0)).toBe(true);
		expect(order()).toEqual(["three@example.com", "one@example.com", "two@example.com"]);
		expect(moveMailbox("", 99)).toBe(true);
		expect(order()).toEqual(["three@example.com", "two@example.com", "one@example.com"]);
		expect(moveMailbox(second, 1)).toBe(false);
		expect(moveMailbox("missing", 0)).toBe(false);
		expect(moveMailbox(second, Number.NaN)).toBe(false);

		rememberMailbox({ slot: second, serverUrl: server, email: "two@example.com", accountId: "a2", shared: true });
		expect(order()).toEqual(["three@example.com", "two@example.com", "one@example.com"]);
		expect(savedMailboxes()[0]?.kind).toBe("imap");
	});
});
