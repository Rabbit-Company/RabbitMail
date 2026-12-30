import { describe, expect, test } from "bun:test";
import { patchJsContact } from "@rabbitmail/protocol";
import type { Fields, Invocation, JmapContactLink } from "../src/local-jmap.ts";
import { contactPatch, JmapContacts, newContactCard } from "../src/local-jmap-contacts.ts";
import { MemoryStore } from "./jmap-fake.ts";

class FakeContacts implements JmapContactLink {
	readonly cards = new Map<string, Fields>();
	readonly calls: Array<[string, Fields]> = [];
	offered = true;
	offline = false;
	maxGet = 2;
	refuse: Fields | null = null;
	books: Fields[] = [
		{ id: "shared", isDefault: false, myRights: { mayWrite: false } },
		{ id: "mine", isDefault: true, myRights: { mayWrite: true } },
	];
	#state = 1;
	#floor = 0;
	#next = 0;
	#log: Array<{ state: number; id: string; kind: "created" | "updated" | "destroyed" }> = [];

	put(card: Fields): string {
		const id = typeof card.id === "string" ? card.id : `c${(this.#next += 1)}`;
		const kind = this.cards.has(id) ? "updated" : "created";
		this.cards.set(id, { "@type": "Card", version: "1.0", addressBookIds: { mine: true }, ...card, id });
		this.#note(id, kind);
		return id;
	}

	remove(id: string): void {
		if (this.cards.delete(id)) this.#note(id, "destroyed");
	}

	forgetHistory(): void {
		this.#floor = this.#state;
	}

	names(): string[] {
		return this.calls.map(([name]) => name);
	}

	#note(id: string, kind: "created" | "updated" | "destroyed"): void {
		this.#state += 1;
		this.#log.push({ state: this.#state, id, kind });
	}

	account(): Promise<{ id: string; maxGet: number } | null> {
		if (this.offline) return Promise.reject(new Error("The mail server could not be reached"));
		return Promise.resolve(this.offered ? { id: "acc", maxGet: this.maxGet } : null);
	}

	call(calls: Invocation[]): Promise<Invocation[]> {
		if (this.offline) return Promise.reject(new Error("The mail server could not be reached"));
		return Promise.resolve(calls.map(([name, input, tag]) => this.#run(name, input, tag)));
	}

	#run(name: string, input: Fields, tag: string): Invocation {
		this.calls.push([name, input]);

		if (input.accountId !== "acc") {
			return ["error", { type: "accountNotFound" }, tag];
		}

		switch (name) {
			case "AddressBook/get":
				return [name, { state: "1", list: this.books, notFound: [] }, tag];
			case "ContactCard/get": {
				const ids = input.ids as string[];
				const properties = input.properties as string[] | undefined;

				if (ids.length > this.maxGet) {
					return ["error", { type: "requestTooLarge" }, tag];
				}

				const list = ids
					.map((id) => this.cards.get(id))
					.filter((card): card is Fields => card !== undefined)
					.map((card) => (properties ? Object.fromEntries(Object.entries(card).filter(([key]) => key === "id" || properties.includes(key))) : card));
				return [name, { state: String(this.#state), list: structuredClone(list), notFound: ids.filter((id) => !this.cards.has(id)) }, tag];
			}
			case "ContactCard/query": {
				const position = (input.position as number) ?? 0;
				const ids = [...this.cards.keys()].sort().slice(position, position + Math.min((input.limit as number) ?? 3, 3));
				return [name, { queryState: String(this.#state), position, ids }, tag];
			}
			case "ContactCard/changes": {
				const since = Number(input.sinceState);

				if (!Number.isInteger(since) || since < this.#floor || since > this.#state) {
					return ["error", { type: "cannotCalculateChanges" }, tag];
				}

				const max = (input.maxChanges as number) ?? 100;
				const latest = new Map<string, { state: number; kinds: string[] }>();

				for (const entry of this.#log.filter((item) => item.state > since)) {
					const found = latest.get(entry.id) ?? { state: entry.state, kinds: [] };
					found.state = entry.state;
					found.kinds.push(entry.kind);
					latest.set(entry.id, found);
				}

				const ordered = [...latest.entries()].sort((left, right) => left[1].state - right[1].state);
				const page = ordered.slice(0, max);
				const created: string[] = [];
				const updated: string[] = [];
				const destroyed: string[] = [];

				for (const [id, found] of page) {
					const born = found.kinds[0] === "created";
					const gone = found.kinds.at(-1) === "destroyed";
					if (born && gone) continue;
					(gone ? destroyed : born ? created : updated).push(id);
				}

				return [
					name,
					{
						oldState: String(since),
						newState: String(page.length < ordered.length ? page.at(-1)![1].state : this.#state),
						hasMoreChanges: page.length < ordered.length,
						created,
						updated,
						destroyed,
					},
					tag,
				];
			}
			case "ContactCard/set": {
				const oldState = String(this.#state);
				const created: Fields = {};
				const notCreated: Fields = {};
				const updated: Fields = {};
				const notUpdated: Fields = {};
				const destroyed: string[] = [];
				const notDestroyed: Fields = {};

				for (const [key, card] of Object.entries((input.create as Fields) ?? {})) {
					if (this.refuse) {
						notCreated[key] = this.refuse;
					} else {
						created[key] = { id: this.put(card as Fields) };
					}
				}

				for (const [id, patch] of Object.entries((input.update as Fields) ?? {})) {
					const card = this.cards.get(id);
					const patched = card ? patchJsContact(card as never, patch as never) : null;

					if (this.refuse) {
						notUpdated[id] = this.refuse;
					} else if (!card || patched === null) {
						notUpdated[id] = { type: "notFound" };
					} else if (typeof patched === "string") {
						notUpdated[id] = { type: "invalidPatch", description: patched };
					} else {
						this.put({ ...(patched as Fields), id });
						updated[id] = null;
					}
				}

				for (const id of (input.destroy as string[]) ?? []) {
					if (this.cards.has(id)) {
						this.remove(id);
						destroyed.push(id);
					} else {
						notDestroyed[id] = { type: "notFound" };
					}
				}

				return [name, { oldState, newState: String(this.#state), created, notCreated, updated, notUpdated, destroyed, notDestroyed }, tag];
			}
			default:
				return ["error", { type: "unknownMethod" }, tag];
		}
	}
}

const input = (name: string, emails: string[] = [], phones: string[] = [], organization = "", note = "") => ({ name, emails, phones, organization, note });

function seeded(): FakeContacts {
	const server = new FakeContacts();
	server.put({
		id: "ana",
		name: {
			components: [
				{ kind: "surname", value: "Novak" },
				{ kind: "given", value: "Ana" },
			],
		},
		emails: { home: { address: "Ana@Home.example" }, work: { address: "ana@work.example", pref: 1, contexts: { work: true }, label: "Office" } },
		phones: { p1: { number: "+386 40 111 222", features: { mobile: true } } },
		organizations: { o1: { name: "Rabbit Company", units: [{ name: "Engineering" }] } },
		notes: { n1: { note: "First" }, n2: { note: "Second" } },
		addresses: { a1: { full: "Glavna ulica 1, Ljubljana" } },
		updated: "2026-12-01T10:00:00Z",
	});
	server.put({
		id: "bor",
		name: {
			components: [
				{ kind: "given", value: "Bor" },
				{ kind: "separator", value: " van " },
				{ kind: "surname", value: "Kos" },
			],
			isOrdered: true,
		},
	});
	server.put({ id: "firm", kind: "org", organizations: { o1: { name: "Zajec d.o.o." } } });
	server.put({ id: "mail", emails: { e1: { address: "only@example.org" } } });
	server.put({ id: "team", kind: "group", name: { full: "Team" }, members: { x: true } });
	return server;
}

describe("contacts of a JMAP account", () => {
	test("lists people with a name to show and leaves groups out", async () => {
		const server = seeded();
		const contacts = new JmapContacts(server);
		expect(contacts.offered).toBeNull();
		const list = await contacts.listContacts();
		expect(contacts.offered).toBe(true);
		expect(list).toEqual([
			{
				id: "ana",
				name: "Ana Novak",
				emails: ["ana@work.example", "ana@home.example"],
				phones: ["+386 40 111 222"],
				organization: "Rabbit Company",
				note: "First\nSecond",
				updatedAt: "2026-12-01T10:00:00Z",
			},
			{ id: "bor", name: "Bor van Kos", emails: [], phones: [], organization: "", note: "", updatedAt: "" },
			{ id: "mail", name: "only@example.org", emails: ["only@example.org"], phones: [], organization: "", note: "", updatedAt: "" },
			{ id: "firm", name: "Zajec d.o.o.", emails: [], phones: [], organization: "Zajec d.o.o.", note: "", updatedAt: "" },
		]);
		const gets = server.calls.filter(([name, sent]) => name === "ContactCard/get" && (sent.ids as string[]).length > 0);
		expect(gets.map(([, sent]) => (sent.ids as string[]).length)).toEqual([2, 2, 1]);
		expect(gets.every(([, sent]) => (sent.properties as string[]).includes("emails"))).toBe(true);
	});

	test("later looks only ask for what changed", async () => {
		const server = seeded();
		const contacts = new JmapContacts(server);
		await contacts.listContacts();
		server.calls.length = 0;
		expect((await contacts.listContacts()).length).toBe(4);
		expect(server.names()).toEqual(["ContactCard/changes"]);

		server.put({ id: "cene", name: { full: "Cene Zajc" } });
		server.put({ ...server.cards.get("bor")!, name: { full: "Bor Kos" } });
		server.remove("mail");
		server.calls.length = 0;
		expect((await contacts.listContacts()).map((contact) => contact.name)).toEqual(["Ana Novak", "Bor Kos", "Cene Zajc", "Zajec d.o.o."]);
		expect(server.names()).toEqual(["ContactCard/changes", "ContactCard/get"]);

		server.put({ id: "dan", name: { full: "Dan Hren" } });
		server.forgetHistory();
		server.calls.length = 0;
		expect((await contacts.listContacts()).map((contact) => contact.name)).toContain("Dan Hren");
		expect(server.names()).toContain("ContactCard/query");
	});

	test("adds a contact to the address book that can be written to", async () => {
		const server = new FakeContacts();
		const contacts = new JmapContacts(server);
		const saved = await contacts.saveContact(
			"",
			input("Maja Ana Kranjc", ["Maja@Example.org", "maja@example.org "], ["+386 31 222 333"], "Rabbit", "Likes tea"),
		);
		expect(saved).toEqual({
			id: "c1",
			name: "Maja Ana Kranjc",
			emails: ["maja@example.org"],
			phones: ["+386 31 222 333"],
			organization: "Rabbit",
			note: "Likes tea",
			updatedAt: "",
		});
		expect(server.cards.get("c1")).toMatchObject({
			"@type": "Card",
			version: "1.0",
			addressBookIds: { mine: true },
			name: {
				full: "Maja Ana Kranjc",
				components: [
					{ kind: "given", value: "Maja Ana" },
					{ kind: "surname", value: "Kranjc" },
				],
			},
			emails: { e1: { address: "Maja@Example.org" } },
			phones: { p1: { number: "+386 31 222 333" } },
			organizations: { o1: { name: "Rabbit" } },
			notes: { n1: { note: "Likes tea" } },
		});
		expect((await contacts.listContacts()).map((contact) => contact.id)).toEqual(["c1"]);
		expect(newContactCard("b", input("", [], [], "Zajec d.o.o."))).toEqual({
			"@type": "Card",
			version: "1.0",
			addressBookIds: { b: true },
			kind: "org",
			organizations: { o1: { name: "Zajec d.o.o." } },
		});

		server.books = [{ id: "shared", myRights: { mayWrite: false } }];
		await expect(new JmapContacts(server).saveContact("", input("Nobody"))).rejects.toThrow("No address book was found");
	});

	test("an edit changes only what was edited and keeps everything else on the card", async () => {
		const server = seeded();
		const contacts = new JmapContacts(server);
		await contacts.listContacts();
		server.calls.length = 0;
		const saved = await contacts.saveContact(
			"ana",
			input("Ana Novak", ["ana@work.example", "ana@new.example", "third@example.org"], [], "Rabbit Company", "First\nSecond"),
		);
		expect(saved.emails).toEqual(["ana@work.example", "ana@new.example", "third@example.org"]);
		const update = server.calls.find(([name]) => name === "ContactCard/set")![1].update as Record<string, Fields>;
		expect(update.ana).toEqual({ "emails/home/address": "ana@new.example", "emails/e1": { address: "third@example.org" }, phones: null });
		const card = server.cards.get("ana")!;
		expect(card.emails).toEqual({
			home: { address: "ana@new.example" },
			work: { address: "ana@work.example", pref: 1, contexts: { work: true }, label: "Office" },
			e1: { address: "third@example.org" },
		});
		expect(card.phones).toBeUndefined();
		expect(card.addresses).toEqual({ a1: { full: "Glavna ulica 1, Ljubljana" } });
		expect(card.notes).toEqual({ n1: { note: "First" }, n2: { note: "Second" } });
		expect((card.name as Fields).components).toHaveLength(2);

		server.calls.length = 0;
		await contacts.saveContact("ana", input("Ana Novak", ["ana@work.example", "ana@new.example", "third@example.org"], [], "Rabbit Company", "First\nSecond"));
		expect(server.names()).toEqual(["ContactCard/get"]);

		server.calls.length = 0;
		await contacts.listContacts();
		expect(server.names()).toEqual(["ContactCard/changes"]);
		server.put({ id: "late", name: { full: "Late Change" } });
		await contacts.saveContact("ana", input("Ana Novak", ["ana@work.example"], [], "Rabbit Company", "First\nSecond"));
		expect((await contacts.listContacts()).map((contact) => contact.name)).toContain("Late Change");
	});

	test("works out the smallest change for each field", () => {
		const card = seeded().cards.get("ana")!;
		const same = input("Ana Novak", ["ANA@work.example", "ana@home.example"], ["+386 40 111 222"], "Rabbit Company", "First\nSecond");
		expect(contactPatch(card, same)).toEqual({});
		expect(contactPatch(card, { ...same, name: "Ana Kos" })).toEqual({
			name: {
				full: "Ana Kos",
				components: [
					{ kind: "given", value: "Ana" },
					{ kind: "surname", value: "Kos" },
				],
			},
		});
		expect(contactPatch(card, { ...same, name: "" })).toEqual({ name: null });
		expect(contactPatch(card, { ...same, organization: "Zajec" })).toEqual({ "organizations/o1/name": "Zajec" });
		expect(contactPatch(card, { ...same, organization: "" })).toEqual({ "organizations/o1/name": null });
		expect(contactPatch(card, { ...same, note: "One note" })).toEqual({ notes: { n1: { note: "One note" } } });
		expect(contactPatch(card, { ...same, note: "" })).toEqual({ notes: null });
		expect(contactPatch(card, { ...same, emails: [] })).toEqual({ emails: null });
		expect(contactPatch(card, { ...same, emails: ["ana@home.example"] })).toEqual({ "emails/work": null });
		expect(contactPatch(card, { ...same, phones: ["+386 40 111 222", "+386 1 555 000"] })).toEqual({ "phones/p2": { number: "+386 1 555 000" } });

		const plain = { id: "x", name: { full: "Bor" }, notes: { n1: { note: "Old" } }, organizations: { o1: { name: "Firm" }, o2: { name: "Club" } } };
		expect(contactPatch(plain, input("Bor", ["bor@example.org"], ["1"], "Firm", "New"))).toEqual({
			emails: { e1: { address: "bor@example.org" } },
			phones: { p1: { number: "1" } },
			"notes/n1/note": "New",
		});
		expect(contactPatch(plain, input("Bor", [], [], "", "Old"))).toEqual({ "organizations/o1": null });
		expect(contactPatch({ id: "y", kind: "org", organizations: { o1: { name: "Firm" } } }, input("Firm", [], [], "Firm"))).toEqual({});
		expect(contactPatch({ id: "y", organizations: { o1: { name: "Firm" } } }, input("Firm", [], [], ""))).toEqual({ organizations: null });
		expect(contactPatch({ id: "z", emails: { "a/b": { address: "old@example.org" } } }, input("old@example.org", ["new@example.org"]))).toEqual({
			"emails/a~1b/address": "new@example.org",
		});
	});

	test("removes a contact and does not mind one that is already gone", async () => {
		const server = seeded();
		const contacts = new JmapContacts(server);
		await contacts.listContacts();
		await contacts.deleteContact("bor");
		expect(server.cards.has("bor")).toBe(false);
		await contacts.deleteContact("bor");
		expect((await contacts.listContacts()).map((contact) => contact.id)).toEqual(["ana", "mail", "firm"]);
		await expect(contacts.saveContact("bor", input("Bor"))).rejects.toThrow("Contact not found");
	});

	test("says why the server refused a change", async () => {
		const server = seeded();
		const contacts = new JmapContacts(server);
		server.refuse = { type: "overQuota" };
		await expect(contacts.saveContact("", input("New"))).rejects.toThrow("The address book on the server is full");
		server.refuse = { type: "somethingElse", description: "Not today" };
		await expect(contacts.saveContact("ana", input("Ana Kos"))).rejects.toThrow("Not today");
		server.refuse = null;
		expect((await contacts.saveContact("ana", input("Ana Kos"))).name).toBe("Ana Kos");
	});

	test("keeps a copy for when the server cannot be reached", async () => {
		const server = seeded();
		const store = new MemoryStore();
		await new JmapContacts(server, store).listContacts();

		server.offline = true;
		const offline = new JmapContacts(server, store);
		expect((await offline.listContacts()).map((contact) => contact.name)).toEqual(["Ana Novak", "Bor van Kos", "only@example.org", "Zajec d.o.o."]);
		await expect(offline.saveContact("ana", input("Ana Kos"))).rejects.toThrow("could not be reached");
		await expect(new JmapContacts(server, new MemoryStore()).listContacts()).rejects.toThrow("could not be reached");

		server.offline = false;
		server.put({ id: "cene", name: { full: "Cene Zajc" } });
		server.calls.length = 0;
		expect((await offline.listContacts()).map((contact) => contact.name)).toContain("Cene Zajc");
		expect(server.names()).toEqual(["ContactCard/changes", "ContactCard/get"]);
	});

	test("a server without contacts asks for a contacts server instead", async () => {
		const server = seeded();
		server.offered = false;
		const store = new MemoryStore();
		const contacts = new JmapContacts(server, store);
		await expect(contacts.listContacts()).rejects.toThrow("Connect a contacts server in Settings");
		expect(contacts.offered).toBe(false);
		await expect(contacts.saveContact("", input("New"))).rejects.toThrow("Connect a contacts server in Settings");
		expect(server.calls).toEqual([]);
	});
});
