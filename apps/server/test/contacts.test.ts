import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { parseVCard } from "@rabbitmail/protocol";
import { createStandardVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { ContactRepository } from "../src/database/contact-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";

const origin = "https://mail.example.org";
const CARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ana-1\r\nFN:Ana Novak\r\nEMAIL;TYPE=INTERNET:ana@example.com\r\nBDAY:1990-04-01\r\nEND:VCARD\r\n";

describe("contacts", () => {
	let database: SQL;
	let accountId: string;
	let otherId: string;
	let cookie: string;
	let otherCookie: string;
	let auth: string;
	let contacts: ContactRepository;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const appPasswords = new AppPasswordRepository(database);
		contacts = new ContactRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const create = async (email: string) => {
			const vault = await createStandardVault();
			const created = await accounts.create({ email, authenticationPassword: "strong server password", vaultRegistration: vault.registration });
			await vaultKeys.store(created.id, created.vaultRegistration, vault.vaultKey);
			return created;
		};
		const account = await create("owner@example.org");
		const other = await create("other@example.org");
		accountId = account.id;
		otherId = other.id;
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		otherCookie = `rabbitmail_session=${(await sessions.create(other.id)).token}`;
		auth = `Basic ${Buffer.from(`owner@example.org:${(await appPasswords.create(account.id, "Phone")).secret}`).toString("base64")}`;
		app = createServerApp({ allowedOrigins: [origin] }, { accounts, sessions, appPasswords, contacts });
	});

	afterEach(async () => {
		await database.close();
	});

	function api(method: string, path: string, body?: unknown, session = cookie) {
		return app.handle(
			new Request(`${origin}${path}`, {
				method,
				headers: { Cookie: session, Origin: origin, ...(body !== undefined && { "Content-Type": "application/json" }) },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	}

	function dav(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
		return app.handle(new Request(`${origin}${path}`, { method, headers: { Authorization: auth, ...headers }, ...(body !== undefined && { body }) }));
	}

	test("creates, edits, lists and deletes contacts in the app", async () => {
		const created = await api("POST", "/api/v1/contacts", {
			name: "Luka Kos",
			emails: ["Luka@Example.com"],
			phones: ["+386 40 111 222"],
			organization: "Rabbit",
			note: "",
		});
		const { contact } = (await created.json()) as { contact: { id: string } };

		expect(created.status).toBe(201);
		expect((await api("POST", "/api/v1/contacts", { name: "", emails: [], phones: [], organization: "", note: "x" })).status).toBe(400);
		expect(
			(
				await api("PUT", `/api/v1/contacts/${contact.id}`, {
					name: "Luka Kos",
					emails: ["luka@example.com", "l@example.net"],
					phones: [],
					organization: "",
					note: "Friend",
				})
			).status,
		).toBe(200);
		expect(((await (await api("GET", "/api/v1/contacts")).json()) as { contacts: unknown[] }).contacts).toEqual([
			expect.objectContaining({ id: contact.id, name: "Luka Kos", emails: ["luka@example.com", "l@example.net"], phones: [], note: "Friend" }),
		]);
		expect(((await (await api("GET", "/api/v1/contacts", undefined, otherCookie)).json()) as { contacts: unknown[] }).contacts).toEqual([]);
		expect(
			(await api("PUT", `/api/v1/contacts/${contact.id}`, { name: "Taken", emails: [], phones: [], organization: "", note: "" }, otherCookie)).status,
		).toBe(404);
		expect((await api("DELETE", `/api/v1/contacts/${contact.id}`, undefined, otherCookie)).status).toBe(404);
		expect((await api("DELETE", `/api/v1/contacts/${contact.id}`)).status).toBe(204);
		expect(await contacts.list(accountId)).toEqual([]);
	});

	test("serves the address book to other apps over CardDAV", async () => {
		const book = `/carddav/addressbooks/${accountId}/default/`;

		expect((await app.handle(new Request(`${origin}${book}`, { method: "PROPFIND" }))).status).toBe(401);
		expect((await app.handle(new Request(`http://mail.example.org${book}`, { method: "PROPFIND", headers: { Authorization: auth } }))).status).toBe(403);
		expect((await app.handle(new Request(`${origin}/.well-known/carddav`))).headers.get("Location")).toBe("/carddav/");

		const principal = await (await dav("PROPFIND", `/carddav/principals/${accountId}/`, undefined, { Depth: "0" })).text();
		expect(principal).toContain(`<card:addressbook-home-set><d:href>/carddav/addressbooks/${accountId}/</d:href>`);
		const home = await (await dav("PROPFIND", `/carddav/addressbooks/${accountId}/`, undefined, { Depth: "1" })).text();
		expect(home).toContain("<card:addressbook/>");
		const emptyTag = /<cs:getctag>([0-9a-f]+)<\/cs:getctag>/u.exec(home)?.[1];

		const put = await dav("PUT", `${book}ana-1.vcf`, CARD, { "Content-Type": "text/vcard", "If-None-Match": "*" });
		expect(put.status).toBe(201);
		const etag = put.headers.get("ETag")!;
		expect((await dav("PUT", `${book}ana-1.vcf`, CARD, { "If-None-Match": "*" })).status).toBe(412);
		expect((await dav("PUT", `${book}copy.vcf`, CARD)).status).toBe(400);
		expect((await dav("PUT", `${book}bad.vcf`, "not a card")).status).toBe(400);
		expect((await dav("PUT", `${book}../escape.vcf`, CARD)).status).toBe(404);

		const listing = await (await dav("PROPFIND", book, undefined, { Depth: "1" })).text();
		expect(listing).toContain(`<d:href>${book}ana-1.vcf</d:href>`);
		expect(/<cs:getctag>([0-9a-f]+)<\/cs:getctag>/u.exec(listing)?.[1]).not.toBe(emptyTag);

		const multiget = await (
			await dav(
				"REPORT",
				book,
				`<card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop><d:href>${book}ana-1.vcf</d:href><d:href>${book}missing.vcf</d:href></card:addressbook-multiget>`,
			)
		).text();
		expect(multiget).toContain("FN:Ana Novak");
		expect(multiget).toContain("404 Not Found");
		expect(await (await dav("REPORT", book, '<card:addressbook-query xmlns:card="urn:ietf:params:xml:ns:carddav"/>')).text()).toContain("BDAY:1990-04-01");

		const listed = ((await (await api("GET", "/api/v1/contacts")).json()) as { contacts: Array<{ id: string; name: string }> }).contacts;
		expect(listed.map((item) => item.name)).toEqual(["Ana Novak"]);
		await api("PUT", `/api/v1/contacts/${listed[0]!.id}`, {
			name: "Ana Novak",
			emails: ["ana@example.com"],
			phones: ["+386 1 234 5678"],
			organization: "",
			note: "",
		});
		const fetched = await dav("GET", `${book}ana-1.vcf`);
		const card = await fetched.text();
		expect(fetched.headers.get("ETag")).not.toBe(etag);
		expect(card).toContain("BDAY:1990-04-01");
		expect(parseVCard(card)?.phones).toEqual(["+386 1 234 5678"]);

		expect((await dav("DELETE", `${book}ana-1.vcf`, undefined, { "If-Match": etag })).status).toBe(412);
		expect((await dav("DELETE", `${book}ana-1.vcf`, undefined, { "If-Match": fetched.headers.get("ETag")! })).status).toBe(204);
		expect((await dav("GET", `${book}ana-1.vcf`)).status).toBe(404);
		expect((await dav("PROPFIND", `/carddav/addressbooks/${otherId}/default/`, undefined, { Depth: "1" })).status).toBe(404);
	});
});
