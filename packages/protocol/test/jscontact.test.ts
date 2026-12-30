import { describe, expect, test } from "bun:test";
import { invalidJsContactProperties, jsContactToVCard, patchJsContact, vcardToJsContact, type JsObject, type JsonValue } from "../src/jscontact.ts";
import { buildVCard, parseVCard } from "../src/vcard.ts";

const card = (lines: string[]) => ["BEGIN:VCARD", "VERSION:4.0", ...lines, "END:VCARD", ""].join("\r\n");

const APPLE = [
	"BEGIN:VCARD",
	"VERSION:3.0",
	"PRODID:-//Apple Inc.//iOS 18.0//EN",
	"N:Novak;Ana;Marija;;",
	"FN:Ana Novak",
	"ORG:Rabbit d.o.o.;Engineering",
	"item1.EMAIL;type=INTERNET;type=pref:Ana@Example.com",
	"item1.X-ABLabel:_$!<Work>!$_",
	"EMAIL;type=INTERNET;type=HOME:ana.home@example.net",
	"TEL;type=CELL;type=VOICE;type=pref:+386 40 123 456",
	"item2.ADR;type=HOME;type=pref:;;Glavna ulica 1;Ljubljana;;1000;Slovenia",
	"item2.X-ABADR:si",
	"NOTE:Met at the conference\\, room 3\\nSecond line",
	"BDAY;X-APPLE-OMIT-YEAR=1604:1604-04-01",
	"item3.URL;type=pref:https\\://example.com/a,b",
	"item3.X-ABLabel:_$!<HomePage>!$_",
	"PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL",
	" /2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIy",
	"X-SOCIALPROFILE;type=twitter;x-user=ana:http://twitter.com/ana",
	"REV:2026-11-02T10:11:12Z",
	"UID:4E6F-AB12",
	"END:VCARD",
	"",
].join("\r\n");

const RICH: JsObject = {
	"@type": "Card",
	version: "1.0",
	uid: "urn:uuid:1",
	kind: "individual",
	name: {
		components: [
			{ kind: "given", value: "Jane" },
			{ kind: "separator", value: " -- " },
			{ kind: "surname", value: "Doe; Smith" },
			{ kind: "surname2", value: "Roe" },
			{ kind: "generation", value: "Jr." },
		],
		isOrdered: true,
		defaultSeparator: " ",
		sortAs: { surname: "Doe" },
	},
	emails: {
		work: { address: "jane@example.com", contexts: { work: true, private: true }, pref: 2, label: "Main, one" },
		e1: { address: "j@example.org" },
	},
	phones: { p1: { number: "tel:+1-555-0100", features: { mobile: true, text: true }, contexts: { private: true } } },
	addresses: {
		a1: {
			components: [
				{ kind: "number", value: "54321" },
				{ kind: "separator", value: " " },
				{ kind: "name", value: "Oak St" },
				{ kind: "locality", value: "Reston" },
			],
			defaultSeparator: ", ",
			isOrdered: true,
			countryCode: "US",
			full: "54321 Oak St, Reston",
			timeZone: "America/New_York",
		},
		home: {
			components: [
				{ kind: "name", value: "Old Rd 1" },
				{ kind: "locality", value: "Town" },
				{ kind: "country", value: "SI" },
			],
			contexts: { private: true },
		},
	},
	anniversaries: {
		d1: { kind: "birth", date: { month: 4, day: 1 } },
		w: { kind: "wedding", date: { year: 2010, month: 6, day: 5 }, place: { full: "Bled" } },
		x: { kind: "death", date: { "@type": "Timestamp", utc: "2020-01-02T03:04:05Z" } },
	},
	media: {
		m1: { kind: "photo", uri: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png" },
		logo: { kind: "logo", uri: "https://example.com/l.svg", mediaType: "image/svg+xml" },
	},
	notes: { n1: { note: "Line one\nLine, two; three \\ four" } },
	keywords: { friend: true, "a,b": true },
	onlineServices: {
		s1: { service: "Mastodon", uri: "https://example.com/@jane" },
		x: { uri: "xmpp:jane@example.com", vCardName: "impp", pref: 1 },
		u: { service: "Matrix", user: "@jane:example.com" },
	},
	titles: { t1: { name: "Engineer", kind: "title" }, t2: { name: "Lead", kind: "role", organizationId: "o1" } },
	organizations: { o1: { name: "ACME, Inc.", units: [{ name: "R&D" }] } },
	nicknames: { k1: { name: "JD" } },
	links: { l1: { uri: "https://example.com/?a=1,2;b" }, c: { kind: "contact", uri: "mailto:c@example.com" } },
	relatedTo: { "urn:uuid:2": { relation: { friend: true } }, "Ask Bob": { relation: {} } },
	speakToAs: { grammaticalGender: "neuter", pronouns: { q1: { pronouns: "they/them", pref: 1 } } },
	personalInfo: { h: { kind: "hobby", value: "chess" } },
	preferredLanguages: { g1: { language: "sl" } },
	localizations: { sl: { "titles/t1/name": "Inženir" } },
	"example.com:custom": { a: [1, 2, { b: null }] },
	vCardProps: [
		["x-foo", { group: "item9", "x-bar": "Hello" }, "unknown", "World;!"],
		["x-text", {}, "text", "a,b\nc"],
	],
	created: "2020-01-01T00:00:00Z",
	updated: "2026-12-30T10:00:00Z",
	language: "en",
	prodId: "test",
};

describe("vCard to JSContact", () => {
	test("reads a card written by another contacts app", () => {
		const converted = vcardToJsContact(APPLE)!;
		expect(converted["@type"]).toBe("Card");
		expect(converted.version).toBe("1.0");
		expect(converted.uid).toBe("4E6F-AB12");
		expect(converted.updated).toBe("2026-11-02T10:11:12Z");
		expect(converted.name).toEqual({
			full: "Ana Novak",
			components: [
				{ kind: "surname", value: "Novak" },
				{ kind: "given", value: "Ana" },
				{ kind: "given2", value: "Marija" },
			],
		});
		expect(converted.organizations).toEqual({ o1: { name: "Rabbit d.o.o.", units: [{ name: "Engineering" }] } });
		expect(converted.emails).toEqual({
			e1: { address: "Ana@Example.com", pref: 1, label: "Work", "rabbit-company.com:builtInLabel": true },
			e2: { address: "ana.home@example.net", contexts: { private: true } },
		});
		expect(converted.phones).toEqual({ p1: { number: "+386 40 123 456", pref: 1, features: { mobile: true, voice: true } } });
		expect(converted.addresses).toEqual({
			a1: {
				components: [
					{ kind: "name", value: "Glavna ulica 1" },
					{ kind: "locality", value: "Ljubljana" },
					{ kind: "postcode", value: "1000" },
					{ kind: "country", value: "Slovenia" },
				],
				pref: 1,
				contexts: { private: true },
				vCardParams: { group: "item2" },
			},
		});
		expect(converted.anniversaries).toEqual({ d1: { kind: "birth", date: { month: 4, day: 1 } } });
		expect(converted.links).toEqual({ l1: { uri: "https://example.com/a,b", pref: 1, label: "HomePage", "rabbit-company.com:builtInLabel": true } });
		expect(converted.notes).toEqual({ n1: { note: "Met at the conference, room 3\nSecond line" } });
		expect((converted.media as JsObject).m1).toMatchObject({ kind: "photo", mediaType: "image/jpeg" });
		expect(((converted.media as JsObject).m1 as JsObject).uri).toStartWith("data:image/jpeg;base64,/9j/4AAQ");
		expect(converted.vCardProps).toEqual([
			["x-abadr", { group: "item2" }, "unknown", "si"],
			["x-socialprofile", { type: "twitter", "x-user": "ana" }, "unknown", "http://twitter.com/ana"],
		]);
	});

	test("follows the conversion examples of RFC 9555", () => {
		const converted = vcardToJsContact(
			card([
				"UID:urn:uuid:ab4310aa-fa43-11e9-8f0b-362b9e155667",
				"KIND:group",
				"FN:The Doe family",
				'N;SORT-AS="Stevenson,John Philip":Stevenson;John;Philip,Paul;Dr.;Jr.,M.D.,A.C.P.;;Jr.',
				"MEMBER:urn:uuid:03a0e51f-d1aa-4385-8a53-e29025acd8af",
				'TEL;PROP-ID=PHONE-A;VALUE=uri;PREF=1;TYPE="voice,home":tel:+1-555-555-5555;ext=5555',
				"TEL;PROP-ID=PHONE-B;VALUE=uri;TYPE=home:tel:+33-01-23-45-67",
				"ADR;TYPE=work;CC=US:;;54321 Oak St;Reston;VA;20190;USA;;;;54321;Oak St;;;;;;",
				'ADR;JSCOMPS="s,\\, ;10;s, ;11;3":;;54321 Oak St;Reston;;;;;;;54321;Oak St;;;;;;',
				"EMAIL;TYPE=work:jqpublic@xyz.example.com",
				"EMAIL;PREF=1:jane_doe@example.com",
				"IMPP;PREF=1:xmpp:alice@example.com",
				"SOCIALPROFILE;SERVICE-TYPE=Mastodon:https://example.com/@foo",
				"ORG;SORT-AS=ABC:ABC\\, Inc.;North American Division;Marketing",
				"TITLE:Research Scientist",
				"ROLE:Project Leader",
				"CATEGORIES:internet,IETF,Information Technology",
				"BDAY:19531015T231000Z",
				"DEATHDATE:19960415",
				"ANNIVERSARY:19860201",
				"GRAMGENDER:NEUTER",
				"PRONOUNS;PREF=2:they/them",
				"RELATED;TYPE=friend:urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6",
				"RELATED;VALUE=text:Please contact my deputy John for any inquiries.",
				"CREATED:19940930T143510Z",
				"REV:19951031T222710Z",
				"item2.X-FOO;X-BAR=Hello:World!",
				'JSPROP;JSPTR="example.com:foo":{"bar":1234}',
				'JSPROP;JSPTR="phones/PHONE-B/example.com:foo~1bar":"tux hux"',
				'JSPROP;JSPTR="phones/missing/x":1',
			]),
		)!;

		expect(converted.kind).toBe("group");
		expect(converted.members).toEqual({ "urn:uuid:03a0e51f-d1aa-4385-8a53-e29025acd8af": true });
		expect(converted.name).toEqual({
			full: "The Doe family",
			components: [
				{ kind: "surname", value: "Stevenson" },
				{ kind: "given", value: "John" },
				{ kind: "given2", value: "Philip" },
				{ kind: "given2", value: "Paul" },
				{ kind: "title", value: "Dr." },
				{ kind: "credential", value: "M.D." },
				{ kind: "credential", value: "A.C.P." },
				{ kind: "generation", value: "Jr." },
			],
			vCardParams: { "sort-as": "Stevenson,John Philip" },
		});
		expect(converted.phones).toEqual({
			"PHONE-A": { number: "tel:+1-555-555-5555;ext=5555", contexts: { private: true }, features: { voice: true }, pref: 1 },
			"PHONE-B": { number: "tel:+33-01-23-45-67", contexts: { private: true }, "example.com:foo/bar": "tux hux" },
		});
		expect(converted.addresses).toEqual({
			a1: {
				contexts: { work: true },
				countryCode: "US",
				components: [
					{ kind: "locality", value: "Reston" },
					{ kind: "region", value: "VA" },
					{ kind: "postcode", value: "20190" },
					{ kind: "country", value: "USA" },
					{ kind: "number", value: "54321" },
					{ kind: "name", value: "Oak St" },
				],
			},
			a2: {
				components: [
					{ kind: "number", value: "54321" },
					{ kind: "separator", value: " " },
					{ kind: "name", value: "Oak St" },
					{ kind: "locality", value: "Reston" },
				],
				defaultSeparator: ", ",
				isOrdered: true,
			},
		});
		expect(converted.emails).toEqual({
			e1: { address: "jqpublic@xyz.example.com", contexts: { work: true } },
			e2: { address: "jane_doe@example.com", pref: 1 },
		});
		expect(converted.onlineServices).toEqual({
			s1: { uri: "xmpp:alice@example.com", pref: 1, vCardName: "impp" },
			s2: { service: "Mastodon", uri: "https://example.com/@foo" },
		});
		expect(converted.organizations).toEqual({
			o1: { name: "ABC, Inc.", units: [{ name: "North American Division" }, { name: "Marketing" }], vCardParams: { "sort-as": "ABC" } },
		});
		expect(converted.titles).toEqual({ t1: { kind: "title", name: "Research Scientist" }, t2: { kind: "role", name: "Project Leader" } });
		expect(converted.keywords).toEqual({ internet: true, IETF: true, "Information Technology": true });
		expect(converted.anniversaries).toEqual({
			d1: { kind: "birth", date: { "@type": "Timestamp", utc: "1953-10-15T23:10:00Z" } },
			d2: { kind: "death", date: { year: 1996, month: 4, day: 15 } },
			d3: { kind: "wedding", date: { year: 1986, month: 2, day: 1 } },
		});
		expect(converted.speakToAs).toEqual({ grammaticalGender: "neuter", pronouns: { q1: { pronouns: "they/them", pref: 2 } } });
		expect(converted.relatedTo).toEqual({
			"urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6": { relation: { friend: true } },
			"Please contact my deputy John for any inquiries.": { relation: {} },
		});
		expect(converted.created).toBe("1994-09-30T14:35:10Z");
		expect(converted.updated).toBe("1995-10-31T22:27:10Z");
		expect(converted.vCardProps).toEqual([["x-foo", { "x-bar": "Hello", group: "item2" }, "unknown", "World!"]]);
		expect(converted["example.com:foo"]).toEqual({ bar: 1234 });
	});

	test("refuses what is not one vCard and fills in a missing UID", () => {
		expect(vcardToJsContact("BEGIN:VCARD\r\nFN:Missing end\r\n")).toBeNull();
		expect(vcardToJsContact("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n")).toBeNull();
		expect(vcardToJsContact(card(["FN:No id"]), "fallback-1")?.uid).toBe("fallback-1");
	});
});

describe("JSContact to vCard", () => {
	test("writes a card that older contacts apps and the RabbitMail client can read", () => {
		const written = jsContactToVCard(RICH);
		expect(written).toStartWith("BEGIN:VCARD\r\nVERSION:3.0\r\n");
		expect(written).toEndWith("END:VCARD\r\n");
		expect(written).toContain('N;JSCOMPS="s, ;1;s, -- ;0;5;6":Doe\\; Smith,Roe;Jane;;;Jr.;Roe;Jr.');
		expect(written).toContain("item1.EMAIL;TYPE=work,home;PREF=2;PROP-ID=work:jane@example.com\r\nitem1.X-ABLabel:Main\\, one");
		expect(written).toContain("TEL;TYPE=home,cell,text;VALUE=uri:tel:+1-555-0100");
		expect(written).toContain("PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=");
		expect(written).toContain("BDAY;X-APPLE-OMIT-YEAR=1604:1604-04-01");
		expect(written).toContain("REV:20261230T100000Z");
		expect(written.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true);
		expect(parseVCard(written)).toEqual({
			uid: "urn:uuid:1",
			name: "Jane -- Doe; Smith Roe Jr.",
			emails: ["jane@example.com", "j@example.org"],
			phones: ["+1-555-0100"],
			organization: "ACME, Inc., R&D",
			note: "Line one\nLine, two; three \\ four",
		});
	});

	test("loses nothing on the way to a vCard and back", () => {
		expect(vcardToJsContact(jsContactToVCard(RICH))).toEqual(RICH);
	});

	test("keeps a card from another app unchanged through a rewrite", () => {
		const first = vcardToJsContact(APPLE)!;
		const rewritten = jsContactToVCard(first);
		expect(vcardToJsContact(rewritten)).toEqual(first);
		expect(rewritten).not.toContain("JSPROP");
		expect(rewritten).toContain("item2.ADR;TYPE=home,pref:;;Glavna ulica 1;Ljubljana;;1000;Slovenia");
		expect(rewritten).toContain("item2.X-ABADR:si");
		expect(rewritten).toContain("item1.X-ABLabel:_$!<Work>!$_");
		expect(rewritten).toContain("item3.X-ABLabel:_$!<HomePage>!$_");
		const plain = jsContactToVCard({ ...first, emails: { e1: { address: "ana@example.com", label: "Work" } } });
		expect(plain).toContain("X-ABLabel:Work\r\n");
		expect((vcardToJsContact(plain)!.emails as Record<string, unknown>).e1).toEqual({ address: "ana@example.com", label: "Work" });
		expect(parseVCard(rewritten)).toEqual(parseVCard(APPLE));
	});

	test("an edit in the web client drops extra details of the fields it rewrites and keeps the rest", () => {
		const written = jsContactToVCard({
			uid: "u1",
			name: { full: "Ana Novak" },
			emails: { work: { address: "ana@example.com", "example.com:colour": "red" } },
			titles: { t1: { name: "Engineer", "example.com:rank": 3 } },
		});
		expect(written).toContain('JSPROP;JSPTR="emails/work/example.com:colour"');
		const edited = buildVCard("u1", { name: "Ana Kos", emails: ["new@example.com"], phones: [], organization: "", note: "" }, written);
		expect(edited).not.toContain("example.com:colour");
		expect(vcardToJsContact(edited)).toMatchObject({
			name: { full: "Ana Kos" },
			emails: { e1: { address: "new@example.com" } },
			titles: { t1: { name: "Engineer", "example.com:rank": 3 } },
		});
	});

	test("gives a card without a name something to show", () => {
		const written = jsContactToVCard({ uid: "u1", emails: { e1: { address: "only@example.com" } } });
		expect(written).toContain("FN;DERIVED=TRUE:only@example.com");
		expect(written).toContain("N;DERIVED=TRUE:;only@example.com;;;");
		expect(vcardToJsContact(written)).toEqual({ "@type": "Card", version: "1.0", uid: "u1", emails: { e1: { address: "only@example.com" } } });
		expect(parseVCard(written)?.name).toBe("only@example.com");
	});

	test("survives values that try to break out of a line", () => {
		const hostile: JsObject = {
			uid: "u2",
			name: { full: "Eve\r\nEND:VCARD\r\nBEGIN:VCARD" },
			emails: { e1: { address: "a@example.com\r\nX-INJECTED:1", label: 'quote " and ^ caret\nnew line' } },
			notes: { n1: { note: "x\r\nEMAIL:injected@example.com" } },
			links: { l1: { uri: "https://example.com/\r\nTEL:1" } },
			addresses: { a1: { full: 'Line 1\nLine "2"; end', components: [{ kind: "locality", value: "A;B,C\\D\nE" }] } },
			vCardProps: [["x-evil", { "x-p": 'a"b\nc' }, "unknown", "v\r\nEMAIL:x@example.com"]],
		};
		const written = jsContactToVCard(hostile);
		const lines = written.split("\r\n");
		expect(lines.filter((line) => line.startsWith("BEGIN:"))).toEqual(["BEGIN:VCARD"]);
		expect(lines.filter((line) => line.startsWith("END:"))).toEqual(["END:VCARD"]);
		expect(lines.filter((line) => /^(?:X-INJECTED|EMAIL:injected|EMAIL:x@|TEL)/u.test(line))).toEqual([]);
		expect(lines.filter((line) => /^(?:item\d+\.)?EMAIL/u.test(line)).length).toBe(1);
		expect(vcardToJsContact(written)).toEqual({ "@type": "Card", version: "1.0", ...hostile });
	});

	test("round trips generated cards of every shape", () => {
		let seed = 20261230;
		const random = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed / 2147483648;
		};
		const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;
		const maybe = (chance: number) => random() < chance;
		const words = ["Ana", "O'Brien", "x;y", "a,b", "back\\slash", "naïve", "名前", "two words", "line\nbreak", 'q"uote', "caret^", "tab\tbed", ":colon", "=eq"];
		const ids = ["e1", "e2", "p1", "a1", "work", "HOME-1", "x_y", "n1", "o1", "t1", "s1", "l1", "m1", "d1", "k1", "c1", "g1", "h1", "r1", "y1", "q1", "z9"];
		const common = (entry: JsObject): JsObject => ({
			...entry,
			...(maybe(0.3) && { contexts: pick<JsObject>([{ private: true }, { work: true }, { private: true, work: true }, { other: true }]) }),
			...(maybe(0.3) && { pref: pick([1, 2, 50, 100]) }),
			...(maybe(0.2) && { label: pick(words) }),
			...(maybe(0.1) && { "example.com:extra": pick<JsonValue>([1, "x", [1, 2], { deep: true }]) }),
			...(maybe(0.1) && { vCardParams: pick<JsObject>([{ "x-custom": pick(words) }, { group: "shared1" }, { type: ["x-one", "x-two"] }]) }),
		});
		const map = (make: () => JsObject): JsObject => {
			const entries: JsObject = {};

			for (let count = Math.floor(random() * 4); count > 0; count -= 1) {
				entries[pick(ids)] = common(make());
			}

			return entries;
		};
		const component = (kinds: string[]): JsObject => ({ kind: pick(kinds), value: pick(words) });
		const list = (kinds: string[]): JsonValue[] => Array.from({ length: 1 + Math.floor(random() * 4) }, () => component(kinds));
		const nameKinds = ["surname", "given", "given2", "title", "credential", "surname2", "generation"];
		const addressKinds = [
			"postOfficeBox",
			"apartment",
			"name",
			"locality",
			"region",
			"postcode",
			"country",
			"room",
			"floor",
			"number",
			"building",
			"block",
			"district",
			"landmark",
		];
		const date = (): JsObject =>
			pick<JsObject>([
				{ year: 1990, month: 4, day: 1 },
				{ month: 12, day: 31 },
				{ year: 2001 },
				{ year: 2001, month: 2 },
				{ day: 3 },
				{ "@type": "Timestamp", utc: "2020-01-02T03:04:05Z" },
				{ year: 1604, month: 1, day: 1 },
				{ year: 2000, month: 1, day: 1, calendarScale: "gregorian" },
			]);
		const optional: Array<[string, () => JsonValue]> = [
			["kind", () => pick(["individual", "group", "org", "location"])],
			[
				"name",
				() => ({
					...(maybe(0.7) && { full: pick(words) }),
					...(maybe(0.7) && { components: list([...nameKinds, ...(maybe(0.3) ? ["separator"] : [])]) }),
					...(maybe(0.4) && { isOrdered: maybe(0.5) }),
					...(maybe(0.2) && { defaultSeparator: pick([" ", ", ", ";"]) }),
				}),
			],
			["nicknames", () => map(() => ({ name: pick(words) }))],
			["organizations", () => map(() => ({ ...(maybe(0.8) && { name: pick(words) }), ...(maybe(0.5) && { units: [{ name: pick(words) }] }) }))],
			["titles", () => map(() => ({ name: pick(words), kind: pick(["title", "role", "other"]) }))],
			["emails", () => map(() => ({ address: `${pick(["a", "b.c", "d+e"])}@example.com` }))],
			[
				"phones",
				() =>
					map(() => ({
						number: pick(["+386 40 123 456", "tel:+1-555-0100", "112"]),
						...(maybe(0.4) && { features: pick<JsObject>([{ mobile: true }, { voice: true, fax: true }, { odd: true }]) }),
					})),
			],
			[
				"addresses",
				() =>
					map(() => ({
						...(maybe(0.9) && { components: list([...addressKinds, ...(maybe(0.3) ? ["separator"] : [])]) }),
						...(maybe(0.4) && { isOrdered: maybe(0.5) }),
						...(maybe(0.3) && { full: pick(words) }),
						...(maybe(0.3) && { countryCode: "SI" }),
					})),
			],
			[
				"onlineServices",
				() =>
					map(() =>
						pick<JsObject>([
							{ uri: "xmpp:a@example.com", vCardName: "impp" },
							{ service: "Mastodon", uri: "https://example.com/@a" },
							{ service: "Matrix", user: "@a:example.com" },
							{ user: pick(words) },
						]),
					),
			],
			[
				"links",
				() =>
					map(() =>
						pick<JsObject>([
							{ uri: "https://example.com/?a=1,2;b" },
							{ kind: "contact", uri: "mailto:a@example.com" },
							{ kind: "odd", uri: "https://example.org" },
						]),
					),
			],
			[
				"media",
				() =>
					map(() =>
						pick<JsObject>([
							{ kind: "photo", uri: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png" },
							{ kind: "photo", uri: "data:image/JPEG;base64,AAAA" },
							{ kind: "logo", uri: "https://example.com/l.svg", mediaType: "image/svg+xml" },
							{ kind: "sound", uri: "data:audio/ogg;base64,T2dn" },
							{ kind: "photo", uri: "data:text/plain,hello" },
						]),
					),
			],
			["anniversaries", () => map(() => ({ kind: pick(["birth", "wedding", "death", "other"]), date: date() }))],
			["notes", () => map(() => ({ note: pick(words) }))],
			["keywords", () => ({ [pick(words)]: true, [pick(words)]: true })],
			["members", () => ({ "urn:uuid:03a0e51f-d1aa-4385-8a53-e29025acd8af": true })],
			["preferredLanguages", () => map(() => ({ language: pick(["sl", "en-GB"]) }))],
			["calendars", () => map(() => ({ kind: pick(["calendar", "freeBusy"]), uri: "https://example.com/cal" }))],
			["schedulingAddresses", () => map(() => ({ uri: "mailto:a@example.com" }))],
			["cryptoKeys", () => map(() => ({ uri: "https://example.com/key.asc", ...(maybe(0.5) && { mediaType: "application/pgp-keys" }) }))],
			["directories", () => map(() => ({ kind: pick(["entry", "directory"]), uri: "https://example.com/dir" }))],
			[
				"relatedTo",
				() => ({ [pick(["urn:uuid:2", "Ask Bob", pick(words)])]: { relation: pick<JsObject>([{}, { friend: true }, { friend: true, spouse: true }]) } }),
			],
			[
				"speakToAs",
				() => ({
					...(maybe(0.6) && { grammaticalGender: pick(["neuter", "feminine"]) }),
					...(maybe(0.6) && { pronouns: map(() => ({ pronouns: "they/them" })) }),
				}),
			],
			["personalInfo", () => ({ i1: { kind: "hobby", value: pick(words) } })],
			["language", () => pick(["sl", "en-GB"])],
			["prodId", () => pick(words)],
			["created", () => "2020-01-01T00:00:00Z"],
			["updated", () => pick(["2026-12-30T10:00:00Z", "2026-12-30T10:00:00.5Z"])],
			[
				"vCardProps",
				() => [
					pick<JsonValue>([
						["x-foo", { group: "shared1" }, "unknown", "raw;value,here"],
						["x-text", {}, "text", pick(words)],
						["x-multi", { "x-p": ["a", "b"] }, "unknown", "v"],
					]),
				],
			],
			["example.com:vendor", () => pick<JsonValue>([true, 7, pick(words), { nested: [pick(words)] }])],
		];

		for (let round = 0; round < 400; round += 1) {
			const generated: JsObject = { "@type": "Card", version: "1.0", uid: `uid-${round}` };

			for (const [key, make] of optional) {
				if (maybe(0.35)) {
					generated[key] = make();
				}
			}

			const written = jsContactToVCard(generated);
			const back = vcardToJsContact(written);

			if (!Bun.deepEquals(back, generated, true)) {
				expect({ round, written, back }).toEqual({ round, written, back: generated });
			}

			expect(vcardToJsContact(jsContactToVCard(back!))).toEqual(generated);
			expect(parseVCard(written)?.uid).toBe(`uid-${round}`);
		}
	});
});

describe("JSContact checks", () => {
	test("names the properties with a wrong shape", () => {
		expect(invalidJsContactProperties(RICH)).toEqual([]);
		expect(invalidJsContactProperties({ uid: "u", "example.com:anything": [1, { a: null }] })).toEqual([]);
		expect(
			invalidJsContactProperties({
				"@type": "Group",
				version: "2.0",
				uid: "",
				emails: { "not an id": { address: "a@example.com" } },
				phones: { p1: { features: { mobile: false } } },
				name: { components: [{ kind: "given" }] },
				anniversaries: { d1: { kind: "birth", date: {} } },
				updated: "yesterday",
				keywords: ["a"],
				media: { m1: { uri: "https://example.com/a.png" } },
			}).sort(),
		).toEqual(["@type", "anniversaries", "emails", "keywords", "media", "name", "phones", "uid", "updated", "version"]);
	});

	test("applies a patch and reports the path that cannot be applied", () => {
		const base: JsObject = { uid: "u", name: { full: "Ana" }, emails: { e1: { address: "a@example.com" } }, list: [1, 2] };
		expect(patchJsContact(base, { "name/full": "Ana Novak", "emails/e2": { address: "b@example.com" }, "emails/e1": null, kind: "individual" })).toEqual({
			uid: "u",
			kind: "individual",
			name: { full: "Ana Novak" },
			emails: { e2: { address: "b@example.com" } },
			list: [1, 2],
		});
		expect(base.emails).toEqual({ e1: { address: "a@example.com" } });
		expect(patchJsContact(base, { "phones/p1/number": "1" })).toBe("phones/p1/number");
		expect(patchJsContact(base, { "list/0": 5 })).toBe("list/0");
		expect(patchJsContact(base, { emails: {}, "emails/e1/address": "x@example.com" })).toBe("emails/e1/address");
		expect(patchJsContact(base, { "keywords~1odd": true })).toEqual({ ...base, "keywords/odd": true });
	});
});
