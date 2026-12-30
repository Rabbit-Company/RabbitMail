import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseVCard } from "@rabbitmail/protocol";
import { createHarness, USING, type Harness } from "./jmap-harness.ts";

type Reply = Record<string, any>;

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const BOOK = { default: true };

function person(given: string, surname: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		"@type": "Card",
		version: "1.0",
		addressBookIds: BOOK,
		name: {
			components: [
				{ kind: "given", value: given },
				{ kind: "surname", value: surname },
			],
			isOrdered: true,
		},
		...extra,
	};
}

describe("JMAP contacts", () => {
	let harness: Harness;

	beforeEach(async () => {
		harness = await createHarness();
	});

	afterEach(async () => {
		await harness.close();
	});

	const create = async (cards: Record<string, Record<string, unknown>>): Promise<Reply> => harness.one("ContactCard/set", { create: cards });
	const ids = async (args: Record<string, unknown> = {}): Promise<string[]> => (await harness.one("ContactCard/query", args)).ids;
	const card = async (id: string): Promise<Reply> => (await harness.one("ContactCard/get", { ids: [id] })).list[0];
	const carddav = (path: string, init: RequestInit = {}) =>
		harness.app.handle(
			new Request(`https://localhost/carddav/addressbooks/${harness.account.id}/default/${path}`, {
				...init,
				headers: { Authorization: harness.authorization, ...(init.headers as Record<string, string> | undefined) },
			}),
		);

	test("the session offers contacts and one address book that cannot be changed", async () => {
		const session = (await (await harness.fetch("/jmap/session")).json()) as Reply;
		expect(session.capabilities["urn:ietf:params:jmap:contacts"]).toEqual({});
		expect(session.accounts[harness.account.id].accountCapabilities["urn:ietf:params:jmap:contacts"]).toEqual({
			maxAddressBooksPerCard: 1,
			mayCreateAddressBook: false,
		});
		expect(session.primaryAccounts["urn:ietf:params:jmap:contacts"]).toBe(harness.account.id);

		const books = await harness.one("AddressBook/get", { ids: null });
		expect(books.list).toEqual([
			{
				id: "default",
				name: "Contacts",
				description: null,
				sortOrder: 0,
				isDefault: true,
				isSubscribed: true,
				shareWith: null,
				myRights: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false },
			},
		]);
		expect((await harness.one("AddressBook/get", { ids: ["default", "other"], properties: ["name"] })).notFound).toEqual(["other"]);
		expect(await harness.one("AddressBook/changes", { sinceState: books.state })).toMatchObject({
			newState: books.state,
			created: [],
			updated: [],
			destroyed: [],
		});

		const changed = await harness.one("AddressBook/set", {
			create: { a: { name: "Work" } },
			update: { default: { name: "Mine" }, missing: { name: "x" } },
			destroy: ["default", "missing"],
		});
		expect(changed.created).toBeNull();
		expect(changed.notCreated.a.type).toBe("forbidden");
		expect(changed.notUpdated.default.type).toBe("forbidden");
		expect(changed.notUpdated.missing.type).toBe("notFound");
		expect(changed.notDestroyed.default.type).toBe("forbidden");
		expect(changed.notDestroyed.missing.type).toBe("notFound");
		expect((await harness.one("AddressBook/set", { update: { default: { name: "Contacts" } } })).updated).toEqual({ default: null });
	});

	test("contacts are refused when the capability is not asked for", async () => {
		const [reply] = await harness.api([["ContactCard/get", { accountId: harness.account.id, ids: [] }, "c"]], {
			using: USING.filter((name) => !name.endsWith("contacts")),
		});
		expect(reply).toEqual(["error", { type: "unknownMethod" }, "c"]);
	});

	test("creates, reads, changes and removes a contact", async () => {
		const before = (await harness.one("ContactCard/get", { ids: [] })).state;
		const made = await create({
			a: person("Ana", "Novak", {
				emails: { e1: { address: "ana@example.org", contexts: { work: true }, pref: 1 }, e2: { address: "ana@home.example" } },
				phones: { p1: { number: "+386 40 111 222", features: { mobile: true } } },
				organizations: { o1: { name: "Rabbit Company" } },
				notes: { n1: { note: "Met in Ljubljana,\nlikes tea; and \\ slashes" } },
				anniversaries: { k1: { kind: "birth", date: { "@type": "PartialDate", month: 5, day: 17 } } },
			}),
		});
		const id = made.created.a.id as string;
		expect(id).toMatch(/^[0-9a-f-]{36}$/u);
		expect(made.created.a.uid).toMatch(/^[0-9a-f-]{36}$/u);
		expect(made.oldState).toBe(before);
		expect(made.newState).not.toBe(before);

		const stored = await card(id);
		expect(stored).toMatchObject({
			"@type": "Card",
			version: "1.0",
			id,
			uid: made.created.a.uid,
			addressBookIds: BOOK,
			emails: { e1: { address: "ana@example.org", contexts: { work: true }, pref: 1 }, e2: { address: "ana@home.example" } },
			phones: { p1: { number: "+386 40 111 222", features: { mobile: true } } },
			organizations: { o1: { name: "Rabbit Company" } },
			notes: { n1: { note: "Met in Ljubljana,\nlikes tea; and \\ slashes" } },
			anniversaries: { k1: { kind: "birth", date: { month: 5, day: 17 } } },
		});
		expect(stored.name.components).toEqual([
			{ kind: "given", value: "Ana" },
			{ kind: "surname", value: "Novak" },
		]);
		expect((await harness.one("ContactCard/get", { ids: [id, "nope"], properties: ["emails"] })).notFound).toEqual(["nope"]);
		expect(Object.keys((await harness.one("ContactCard/get", { ids: [id], properties: ["emails"] })).list[0]).sort()).toEqual(["emails", "id"]);

		const changed = await harness.one("ContactCard/set", {
			update: {
				[id]: {
					"emails/e2": null,
					"emails/e1/address": "ana.novak@example.org",
					"phones/p2": { number: "+386 1 555 000", contexts: { work: true } },
					titles: { t1: { name: "Engineer" } },
				},
			},
		});
		expect(changed.notUpdated).toEqual({});
		expect(Object.keys(changed.updated)).toEqual([id]);
		const after = await card(id);
		expect(after.emails).toEqual({ e1: { address: "ana.novak@example.org", contexts: { work: true }, pref: 1 } });
		expect(after.phones.p2).toEqual({ number: "+386 1 555 000", contexts: { work: true } });
		expect(after.titles).toEqual({ t1: { name: "Engineer" } });
		expect(after.notes).toEqual(stored.notes);
		expect(after.uid).toBe(stored.uid);

		const refused = await harness.one("ContactCard/set", {
			update: {
				[id]: { uid: "another" },
				missing: { "emails/e1/address": "x@example.org" },
			},
		});
		expect(refused.notUpdated[id]).toMatchObject({ type: "invalidProperties", properties: ["uid"] });
		expect(refused.notUpdated.missing.type).toBe("notFound");
		expect((await harness.one("ContactCard/set", { update: { [id]: { "emails/zz/address": "x@example.org" } } })).notUpdated[id].type).toBe("invalidPatch");
		expect((await harness.one("ContactCard/set", { update: { [id]: { addressBookIds: { other: true } } } })).notUpdated[id]).toMatchObject({
			type: "invalidProperties",
			properties: ["addressBookIds"],
		});
		expect((await harness.one("ContactCard/set", { update: { [id]: { emails: { e1: { address: 5 } } } } })).notUpdated[id].type).toBe("invalidProperties");
		expect((await card(id)).emails).toEqual(after.emails);

		const gone = await harness.one("ContactCard/set", { destroy: [id, "missing"] });
		expect(gone.destroyed).toEqual([id]);
		expect(gone.notDestroyed.missing.type).toBe("notFound");
		expect((await harness.one("ContactCard/get", { ids: [id] })).notFound).toEqual([id]);
	});

	test("refuses contacts that are not valid and state that has moved on", async () => {
		const made = await create({
			a: person("Ana", "Novak", { uid: "same-uid" }),
			b: person("Bor", "Kos", { uid: "same-uid" }),
			c: { ...person("Cene", "Zajc"), id: "mine" },
			d: person("Dan", "Hren", { addressBookIds: { other: true } }),
			e: person("Eva", "Rus", { emails: "eva@example.org" }),
			f: "nothing" as never,
		});
		expect(Object.keys(made.created)).toEqual(["a"]);
		expect(made.notCreated.b).toMatchObject({ type: "invalidProperties", properties: ["uid"] });
		expect(made.notCreated.c).toMatchObject({ type: "invalidProperties", properties: ["id"] });
		expect(made.notCreated.d).toMatchObject({ type: "invalidProperties", properties: ["addressBookIds"] });
		expect(made.notCreated.e).toMatchObject({ type: "invalidProperties", properties: ["emails"] });
		expect(made.notCreated.f.type).toBe("invalidProperties");

		const [stale] = await harness.api([["ContactCard/set", { accountId: harness.account.id, ifInState: made.oldState, destroy: [made.created.a.id] }, "c"]]);
		expect(stale).toEqual(["error", { type: "stateMismatch" }, "c"]);
		const [copy] = await harness.api([["ContactCard/copy", { accountId: harness.account.id, fromAccountId: harness.other.id, create: {} }, "c"]]);
		expect(copy![1].type).toBe("fromAccountNotFound");
		const [foreign] = await harness.api([["ContactCard/get", { accountId: harness.other.id, ids: null }, "c"]]);
		expect(foreign![1].type).toBe("accountNotFound");
	});

	test("a contact of one mailbox cannot be read or changed from another", async () => {
		const id = (await create({ a: person("Ana", "Novak") })).created.a.id as string;
		const [got, changed, removed] = await harness.api(
			[
				["ContactCard/get", { accountId: harness.other.id, ids: [id] }, "a"],
				["ContactCard/set", { accountId: harness.other.id, update: { [id]: { "name/full": "Taken" } } }, "b"],
				["ContactCard/set", { accountId: harness.other.id, destroy: [id] }, "c"],
			],
			{ authorization: `Basic ${Buffer.from(`${harness.other.email}:${harness.otherSecret}`).toString("base64")}` },
		);
		expect(got![1].notFound).toEqual([id]);
		expect(changed![1].notUpdated[id].type).toBe("notFound");
		expect(removed![1].notDestroyed[id].type).toBe("notFound");
		expect((await card(id)).name.full).toBeUndefined();
	});

	test("finds contacts with filters and sorts them", async () => {
		const made = await create({
			ana: person("Ana", "Novak", {
				emails: { e1: { address: "ana@example.org" } },
				organizations: { o1: { name: "Rabbit Company" } },
				nicknames: { k1: { name: "Anka" } },
				notes: { n1: { note: "Plays the violin" } },
			}),
			bor: person("Bor", "Kos", {
				emails: { e1: { address: "bor@rabbit.example" } },
				phones: { p1: { number: "+386 40 333 444" } },
				addresses: { a1: { components: [{ kind: "locality", value: "Maribor" }], isOrdered: false } },
			}),
			cene: person("Cene", "Zajc", { onlineServices: { s1: { service: "Mastodon", user: "@cene@example.social" } } }),
			team: {
				"@type": "Card",
				version: "1.0",
				kind: "group",
				uid: "team-uid",
				name: { full: "Team" },
				members: { "ana-uid": true },
			},
		});
		const id = (key: string) => made.created[key].id as string;
		expect(Object.keys(made.notCreated)).toEqual([]);

		expect(await ids({ sort: [{ property: "name/given" }] })).toEqual([id("team"), id("ana"), id("bor"), id("cene")]);
		expect(await ids({ filter: { kind: "individual" }, sort: [{ property: "name/surname", isAscending: false }] })).toEqual([id("cene"), id("ana"), id("bor")]);
		expect(await ids({ filter: { kind: "group" } })).toEqual([id("team")]);
		expect(await ids({ filter: { hasMember: "ana-uid" } })).toEqual([id("team")]);
		expect(await ids({ filter: { uid: "team-uid" } })).toEqual([id("team")]);
		expect(await ids({ filter: { inAddressBook: "other" } })).toEqual([]);
		expect((await ids({ filter: { inAddressBook: "default" } })).length).toBe(4);
		expect(await ids({ filter: { email: "RABBIT" } })).toEqual([id("bor")]);
		expect((await ids({ filter: { text: "rabbit" } })).sort()).toEqual([id("ana"), id("bor")].sort());
		expect(await ids({ filter: { text: '"plays the" violin' } })).toEqual([id("ana")]);
		expect(await ids({ filter: { name: "novak ana" } })).toEqual([id("ana")]);
		expect(await ids({ filter: { "name/given": "bor" } })).toEqual([id("bor")]);
		expect(await ids({ filter: { "name/surname": "bor" } })).toEqual([]);
		expect(await ids({ filter: { nickname: "anka" } })).toEqual([id("ana")]);
		expect(await ids({ filter: { organization: "company" } })).toEqual([id("ana")]);
		expect(await ids({ filter: { phone: "333" } })).toEqual([id("bor")]);
		expect(await ids({ filter: { address: "maribor" } })).toEqual([id("bor")]);
		expect(await ids({ filter: { onlineService: "mastodon" } })).toEqual([id("cene")]);
		expect(await ids({ filter: { note: "violin" } })).toEqual([id("ana")]);
		expect(await ids({ filter: { createdAfter: "2100-01-01T00:00:00Z" } })).toEqual([]);
		expect((await ids({ filter: { updatedBefore: "2100-01-01T00:00:00Z" } })).length).toBe(4);
		expect(
			await ids({
				filter: {
					operator: "AND",
					conditions: [{ kind: "individual" }, { operator: "NOT", conditions: [{ email: "example.org" }, { "name/given": "cene" }] }],
				},
			}),
		).toEqual([id("bor")]);
		expect(
			(await ids({ filter: { operator: "OR", conditions: [{ "name/given": "ana" }, { "name/given": "cene" }] }, sort: [{ property: "name/given" }] })).length,
		).toBe(2);

		const page = await harness.one("ContactCard/query", {
			filter: { kind: "individual" },
			sort: [{ property: "name/given" }],
			position: 1,
			limit: 1,
			calculateTotal: true,
		});
		expect(page).toMatchObject({ ids: [id("bor")], position: 1, total: 3, canCalculateChanges: true });

		const [badFilter, badSort, badDate] = await harness.api([
			["ContactCard/query", { accountId: harness.account.id, filter: { colour: "red" } }, "a"],
			["ContactCard/query", { accountId: harness.account.id, sort: [{ property: "colour" }] }, "b"],
			["ContactCard/query", { accountId: harness.account.id, filter: { createdBefore: "yesterday" } }, "c"],
		]);
		expect(badFilter![1].type).toBe("unsupportedFilter");
		expect(badSort![1].type).toBe("unsupportedSort");
		expect(badDate![1].type).toBe("invalidArguments");
	});

	test("reports what changed since a state, also for a query", async () => {
		const first = await create({ ana: person("Ana", "Novak"), bor: person("Bor", "Kos") });
		const ana = first.created.ana.id as string;
		const bor = first.created.bor.id as string;
		const state = first.newState as string;
		const queryState = (await harness.one("ContactCard/query", { sort: [{ property: "name/given" }] })).queryState as string;

		const cene = (await create({ cene: person("Cene", "Zajc") })).created.cene.id as string;
		await harness.one("ContactCard/set", { update: { [ana]: { "name/full": "Ana N." } }, destroy: [bor] });

		const changes = await harness.one("ContactCard/changes", { sinceState: state });
		expect(changes).toMatchObject({ oldState: state, hasMoreChanges: false, created: [cene], updated: [ana], destroyed: [bor] });
		expect(changes.newState).toBe((await harness.one("ContactCard/get", { ids: [] })).state);
		expect(await harness.one("ContactCard/changes", { sinceState: changes.newState })).toMatchObject({ created: [], updated: [], destroyed: [] });

		const limited = await harness.one("ContactCard/changes", { sinceState: state, maxChanges: 1 });
		expect(limited.hasMoreChanges).toBe(true);
		expect(limited.created.length + limited.updated.length + limited.destroyed.length).toBe(1);

		const query = await harness.one("ContactCard/queryChanges", { sinceQueryState: queryState, sort: [{ property: "name/given" }], calculateTotal: true });
		expect(query.newQueryState).toBe(changes.newState);
		expect(query.total).toBe(2);
		expect([...query.removed].sort()).toEqual([ana, bor, cene].sort());
		expect(query.added).toEqual([
			{ id: ana, index: 0 },
			{ id: cene, index: 1 },
		]);

		const [unknown] = await harness.api([["ContactCard/changes", { accountId: harness.account.id, sinceState: "nonsense" }, "c"]]);
		expect(unknown![1].type).toBe("cannotCalculateChanges");
	});

	test("takes a picture from an upload and gives it back as a download", async () => {
		const upload = await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", headers: { "Content-Type": "image/png" }, body: PIXEL });
		const blobId = ((await upload.json()) as { blobId: string }).blobId;
		const made = await create({ a: person("Ana", "Novak", { media: { m1: { kind: "photo", blobId } } }) });
		const id = made.created.a.id as string;
		const media = (await card(id)).media.m1;
		expect(media.kind).toBe("photo");
		expect(media.mediaType).toBe("image/png");
		expect(media.uri).toBeUndefined();
		expect(media.blobId).toMatch(/^C[0-9a-f-]{36}[A-Za-z0-9_-]{22}$/u);
		expect(made.created.a.media.m1.blobId).toBe(media.blobId);

		const download = await harness.fetch(`/jmap/download/${harness.account.id}/${media.blobId}/photo.png?type=image/png`);
		expect(download.status).toBe(200);
		expect(Buffer.from(await download.arrayBuffer()).equals(PIXEL)).toBe(true);
		const stranger = await harness.fetch(
			`/jmap/download/${harness.other.id}/${media.blobId}/photo.png`,
			{},
			`Basic ${Buffer.from(`${harness.other.email}:${harness.otherSecret}`).toString("base64")}`,
		);
		expect(stranger.status).toBe(404);

		const stored = (await harness.contacts.byId(harness.account.id, id))!;
		expect(stored.vcard).toContain("PHOTO;ENCODING=b;TYPE=PNG:");

		await harness.one("ContactCard/set", { update: { [id]: { "name/full": "Ana with a picture" } } });
		const kept = (await card(id)).media.m1;
		expect(kept.blobId).toBe(media.blobId);

		const copied = await create({ b: person("Bor", "Kos", { media: { m1: { kind: "photo", blobId: media.blobId } } }) });
		expect((await card(copied.created.b.id)).media.m1.blobId.slice(37)).toBe(media.blobId.slice(37));

		const text = await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", headers: { "Content-Type": "text/html" }, body: "<b>hi</b>" });
		const textBlob = ((await text.json()) as { blobId: string }).blobId;
		const refused = await create({
			c: person("Cene", "Zajc", { media: { m1: { kind: "photo", blobId: textBlob } } }),
			d: person("Dan", "Hren", { media: { m1: { kind: "photo", blobId: "G0000" } } }),
			e: person("Eva", "Rus", { media: { m1: { kind: "photo", uri: `data:image/png;base64,${Buffer.alloc(300 * 1024, 1).toString("base64")}` } } }),
		});
		expect(refused.created).toBeNull();
		expect(refused.notCreated.c.type).toBe("invalidProperties");
		expect(refused.notCreated.d).toMatchObject({ type: "blobNotFound", notFound: ["G0000"] });
		expect(refused.notCreated.e.type).toBe("tooLarge");
	});

	test("contacts written over CardDAV show up over JMAP with their changes", async () => {
		const state = (await harness.one("ContactCard/get", { ids: [] })).state as string;
		const vcard = [
			"BEGIN:VCARD",
			"VERSION:3.0",
			"UID:dav-1",
			"FN:Maja Kranjc",
			"N:Kranjc;Maja;;;",
			"item1.EMAIL;TYPE=INTERNET,WORK,pref:maja@example.org",
			"item1.X-ABLabel:_$!<Other>!$_",
			"TEL;TYPE=CELL:+386 31 222 333",
			"X-CUSTOM-FIELD;X-PARAM=1:kept as it is",
			"END:VCARD",
			"",
		].join("\r\n");
		const put = await carddav("maja.vcf", { method: "PUT", headers: { "Content-Type": "text/vcard" }, body: vcard });
		expect(put.status).toBe(201);

		const changes = await harness.one("ContactCard/changes", { sinceState: state });
		expect(changes.created).toHaveLength(1);
		const id = changes.created[0] as string;
		const read = await card(id);
		expect(read.uid).toBe("dav-1");
		expect(read.name.full).toBe("Maja Kranjc");
		expect(Object.values(read.emails)).toEqual([
			{ address: "maja@example.org", contexts: { work: true }, pref: 1, label: "Other", "rabbit-company.com:builtInLabel": true },
		]);
		expect(Object.values(read.phones)).toEqual([{ number: "+386 31 222 333", features: { mobile: true } }]);

		const updated = await harness.one("ContactCard/set", { update: { [id]: { "phones/p2": { number: "+386 1 444 555" } } } });
		expect(updated.notUpdated).toEqual({});
		const fetched = await carddav("maja.vcf");
		expect(fetched.status).toBe(200);
		const text = await fetched.text();
		expect(text).toContain("VERSION:3.0");
		expect(text).toContain("X-CUSTOM-FIELD;X-PARAM=1:kept as it is");
		expect(text).toContain("X-ABLabel:_$!<Other>!$_");
		const parsed = parseVCard(text)!;
		expect(parsed.name).toBe("Maja Kranjc");
		expect(parsed.emails).toEqual(["maja@example.org"]);
		expect(parsed.phones).toEqual(["+386 31 222 333", "+386 1 444 555"]);

		const before = (await harness.one("ContactCard/get", { ids: [] })).state as string;
		expect((await carddav("maja.vcf", { method: "DELETE" })).status).toBe(204);
		expect((await harness.one("ContactCard/changes", { sinceState: before })).destroyed).toEqual([id]);
	});

	test("contacts changed in the web client show up over JMAP", async () => {
		const state = (await harness.one("ContactCard/get", { ids: [] })).state as string;
		const made = await harness.contacts.create(harness.account.id, {
			name: "Tina Vidmar",
			emails: ["tina@example.org"],
			phones: ["+386 41 000 111"],
			organization: "Vidmar",
			note: "From the web",
		});
		const created = await harness.one("ContactCard/changes", { sinceState: state });
		expect(created).toMatchObject({ created: [made.id], updated: [], destroyed: [] });
		const read = await card(made.id);
		expect(read.name.full).toBe("Tina Vidmar");
		expect(read.emails).toEqual({ e1: { address: "tina@example.org" } });
		expect(read.phones).toEqual({ p1: { number: "+386 41 000 111", features: { voice: true } } });
		expect(read.organizations).toEqual({ o1: { name: "Vidmar" } });
		expect(read.notes).toEqual({ n1: { note: "From the web" } });
		expect(read.created).toBeUndefined();

		await harness.one("ContactCard/set", { update: { [made.id]: { titles: { t1: { name: "Director" } }, "emails/e1/label": "Main" } } });
		await harness.contacts.update(harness.account.id, made.id, {
			name: "Tina Vidmar",
			emails: ["tina@example.org", "tina@vidmar.example"],
			phones: [],
			organization: "Vidmar",
			note: "",
		});
		const after = await card(made.id);
		expect(Object.values(after.emails).map((entry: any) => entry.address)).toEqual(["tina@example.org", "tina@vidmar.example"]);
		expect(after.phones).toBeUndefined();
		expect(after.titles).toEqual({ t1: { name: "Director" } });
		expect(after.created).toBeUndefined();
		expect((await harness.one("ContactCard/changes", { sinceState: created.newState })).updated).toEqual([made.id]);
	});

	test("a contact made over JMAP is a card other apps can read", async () => {
		const made = await create({
			a: person("Žiga", "Kovač", {
				emails: { e1: { address: "ziga@example.org", contexts: { private: true } } },
				phones: { p1: { number: "+386 40 999 888", features: { voice: true } } },
				organizations: { o1: { name: "Zajček, d. o. o.", units: [{ name: "Razvoj" }] } },
				addresses: {
					a1: {
						components: [
							{ kind: "name", value: "Slovenska cesta" },
							{ kind: "number", value: "1" },
							{ kind: "locality", value: "Ljubljana" },
							{ kind: "postcode", value: "1000" },
							{ kind: "country", value: "Slovenija" },
						],
						countryCode: "SI",
						contexts: { private: true },
					},
				},
			}),
		});
		const stored = (await harness.contacts.byId(harness.account.id, made.created.a.id))!;
		expect(stored.resourceName).toMatch(/^[0-9a-f-]{36}\.vcf$/u);
		expect(stored.name).toBe("Žiga Kovač");
		const lines = stored.vcard.split("\r\n");
		expect(lines[0]).toBe("BEGIN:VCARD");
		expect(lines[1]).toBe("VERSION:3.0");
		expect(lines.filter((line) => line === "END:VCARD")).toHaveLength(1);
		expect(lines.every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true);
		const parsed = parseVCard(stored.vcard)!;
		expect(parsed).toMatchObject({ name: "Žiga Kovač", emails: ["ziga@example.org"], phones: ["+386 40 999 888"], organization: "Zajček, d. o. o., Razvoj" });

		const report = await carddav("", {
			method: "REPORT",
			headers: { "Content-Type": "application/xml", Depth: "1" },
			body: '<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop></card:addressbook-query>',
		});
		expect(report.status).toBe(207);
		expect(await report.text()).toContain("FN;DERIVED=TRUE:Žiga Kovač");
	});

	test("the push stream announces contact changes", async () => {
		const response = await harness.fetch("/jmap/eventsource?types=ContactCard&closeafter=state&ping=0");
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		const waiting = (async () => {
			let text = "";

			while (!/^data: /mu.test(text) || !text.endsWith("\n\n")) {
				const part = await reader.read();

				if (part.done) {
					break;
				}

				text += decoder.decode(part.value, { stream: true });
			}

			return text;
		})();
		await Bun.sleep(20);
		const made = await create({ a: person("Ana", "Novak") });
		const data = JSON.parse(/^data: (.+)$/mu.exec(await waiting)![1]!) as Reply;
		expect(data.changed[harness.account.id]).toEqual({ ContactCard: made.newState });
	});
});

describe("JMAP without contacts", () => {
	test("the methods and the capability are missing when no contact store is given", async () => {
		const harness = await createHarness({ contacts: false });

		try {
			const session = (await (await harness.fetch("/jmap/session")).json()) as Reply;
			expect(session.capabilities["urn:ietf:params:jmap:contacts"]).toBeUndefined();
			expect(session.accounts[harness.account.id].accountCapabilities["urn:ietf:params:jmap:contacts"]).toBeUndefined();
			expect(session.primaryAccounts["urn:ietf:params:jmap:contacts"]).toBeUndefined();
			const response = await harness.fetch("/jmap/api", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ using: USING, methodCalls: [["ContactCard/get", { accountId: harness.account.id, ids: [] }, "c"]] }),
			});
			expect(response.status).toBe(400);
			expect(((await response.json()) as Reply).type).toBe("urn:ietf:params:jmap:error:unknownCapability");
			const stream = await harness.fetch("/jmap/eventsource?types=ContactCard&closeafter=state&ping=0");
			expect(stream.status).toBe(200);
			await stream.body!.cancel();
		} finally {
			await harness.close();
		}
	});
});
