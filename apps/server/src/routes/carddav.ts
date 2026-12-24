import { MAX_VCARD_BYTES } from "@rabbitmail/protocol";
import type { AppPasswordRepository } from "../database/app-password-repository.ts";
import { ContactError, validResourceName, type ContactRepository, type StoredContact } from "../database/contact-repository.ts";
import { basicCredentials, readLimited, xml } from "./caldav.ts";

const XML = "application/xml; charset=utf-8";
const DAV = "1, 3, addressbook";
const VCARD = "text/vcard; charset=utf-8";

function response(body: string, status = 207): Response {
	return new Response(body, { status, headers: { "Content-Type": XML, DAV, "Cache-Control": "no-store" } });
}

function redirect(path: string): Response {
	return new Response(null, { status: 301, headers: { Location: path } });
}

function href(value: string): string {
	return `<d:href>${xml(value)}</d:href>`;
}

function prop(path: string, properties: string): string {
	return `<d:response>${href(path)}<d:propstat><d:prop>${properties}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function multistatus(items: string[]): Response {
	return response(
		`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/">${items.join("")}</d:multistatus>`,
	);
}

function contactProps(contact: StoredContact, includeData: boolean): string {
	return `<d:getetag>${xml(contact.etag)}</d:getetag><d:getcontenttype>${VCARD}</d:getcontenttype>${includeData ? `<card:address-data>${xml(contact.vcard)}</card:address-data>` : ""}`;
}

function paths(accountId: string): { principal: string; home: string; book: string } {
	const encoded = encodeURIComponent(accountId);
	return {
		principal: `/carddav/principals/${encoded}/`,
		home: `/carddav/addressbooks/${encoded}/`,
		book: `/carddav/addressbooks/${encoded}/default/`,
	};
}

export async function handleCardDav(
	request: Request,
	contacts: ContactRepository,
	appPasswords: Pick<AppPasswordRepository, "authenticate">,
	secureDeployment = false,
): Promise<Response | null> {
	const url = new URL(request.url);

	if (url.pathname === "/.well-known/carddav" || url.pathname === "/carddav") {
		return redirect("/carddav/");
	}

	if (!url.pathname.startsWith("/carddav/")) {
		return null;
	}

	if (url.protocol !== "https:" && !secureDeployment) {
		return new Response("CardDAV requires HTTPS", { status: 403 });
	}

	const method = request.method.toUpperCase();

	if (method === "OPTIONS") {
		return new Response(null, { status: 204, headers: { DAV, Allow: "OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE" } });
	}

	const credentials = basicCredentials(request);
	const identity = credentials && (await appPasswords.authenticate(credentials.username, credentials.password));

	if (!identity) {
		return new Response("Authentication required", {
			status: 401,
			headers: { "WWW-Authenticate": 'Basic realm="RabbitMail Contacts"', "Cache-Control": "no-store" },
		});
	}

	const at = paths(identity.accountId);

	if ([at.principal, at.home, at.book].some((path) => url.pathname === path.slice(0, -1))) {
		return redirect(`${url.pathname}/`);
	}

	const root = url.pathname === "/carddav/";
	const principals = url.pathname === "/carddav/principals/";
	const principal = url.pathname === at.principal;
	const home = url.pathname === at.home;
	const book = url.pathname === at.book;
	const resource = url.pathname.startsWith(at.book) ? decodeURIComponent(url.pathname.slice(at.book.length)) : "";

	if (!root && !principals && !principal && !home && !book && !validResourceName(resource)) {
		return new Response("Not found", { status: 404 });
	}

	const principalProps = `<d:resourcetype><d:principal/></d:resourcetype><d:displayname>${xml(identity.email)}</d:displayname><d:principal-URL>${href(at.principal)}</d:principal-URL><card:addressbook-home-set>${href(at.home)}</card:addressbook-home-set><d:current-user-principal>${href(at.principal)}</d:current-user-principal>`;
	const homeProps = `<d:resourcetype><d:collection/></d:resourcetype><d:current-user-principal>${href(at.principal)}</d:current-user-principal><d:principal-collection-set>${href("/carddav/principals/")}</d:principal-collection-set>`;

	if (method === "PROPFIND") {
		const depth = request.headers.get("depth") === "0" ? 0 : 1;

		if (root) {
			return multistatus([prop("/carddav/", homeProps), ...(depth ? [prop("/carddav/principals/", homeProps), prop(at.home, homeProps)] : [])]);
		}

		if (principals) {
			return multistatus([prop("/carddav/principals/", homeProps), ...(depth ? [prop(at.principal, principalProps)] : [])]);
		}

		if (principal) {
			return multistatus([prop(at.principal, principalProps)]);
		}

		const bookProps = `<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Contacts</d:displayname><d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege><d:privilege><d:write-content/></d:privilege><d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege></d:current-user-privilege-set><card:supported-address-data><card:address-data-type content-type="text/vcard" version="3.0"/><card:address-data-type content-type="text/vcard" version="4.0"/></card:supported-address-data><card:max-resource-size>${MAX_VCARD_BYTES}</card:max-resource-size><d:supported-report-set><d:supported-report><d:report><card:addressbook-query/></d:report></d:supported-report><d:supported-report><d:report><card:addressbook-multiget/></d:report></d:supported-report></d:supported-report-set><d:current-user-principal>${href(at.principal)}</d:current-user-principal><cs:getctag>${await contacts.tag(identity.accountId)}</cs:getctag>`;

		if (home) {
			return multistatus([prop(at.home, homeProps), ...(depth ? [prop(at.book, bookProps)] : [])]);
		}

		if (book) {
			const items = [prop(at.book, bookProps)];

			if (depth) {
				for (const contact of await contacts.list(identity.accountId)) {
					items.push(prop(`${at.book}${encodeURIComponent(contact.resourceName)}`, contactProps(contact, false)));
				}
			}

			return multistatus(items);
		}

		const contact = await contacts.byResource(identity.accountId, resource);
		return contact ? multistatus([prop(url.pathname, contactProps(contact, false))]) : new Response("Not found", { status: 404 });
	}

	if (method === "REPORT" && book) {
		const body = await readLimited(request, 256_000);

		if (body === null) {
			return new Response("Report is too large", { status: 413 });
		}

		const multiget = /<(?:[\w-]+:)?addressbook-multiget\b/iu.test(body);

		if (!multiget && !/<(?:[\w-]+:)?addressbook-query\b/iu.test(body)) {
			return new Response("Unsupported report", { status: 400 });
		}

		const all = await contacts.list(identity.accountId);

		if (!multiget) {
			return multistatus(all.map((contact) => prop(`${at.book}${encodeURIComponent(contact.resourceName)}`, contactProps(contact, true))));
		}

		const requested = [...body.matchAll(/<(?:[\w-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?href>/giu)].map(
			(match) => match[1]?.replace(/&amp;/gu, "&").trim() ?? "",
		);
		return multistatus(
			requested.map((item) => {
				let path = "";

				try {
					path = decodeURIComponent(new URL(item, url).pathname);
				} catch {
					path = "";
				}

				const contact = all.find((candidate) => path === `${at.book}${candidate.resourceName}`);
				return contact
					? prop(`${at.book}${encodeURIComponent(contact.resourceName)}`, contactProps(contact, true))
					: `<d:response>${href(item)}<d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
			}),
		);
	}

	if (resource && (method === "GET" || method === "HEAD")) {
		const contact = await contacts.byResource(identity.accountId, resource);
		return contact
			? new Response(method === "HEAD" ? null : contact.vcard, {
					status: 200,
					headers: { "Content-Type": VCARD, ETag: contact.etag, "Cache-Control": "no-store" },
				})
			: new Response("Not found", { status: 404 });
	}

	if (resource && method === "PUT") {
		const existing = await contacts.byResource(identity.accountId, resource);

		if (request.headers.get("if-none-match") === "*" && existing) {
			return new Response("Already exists", { status: 412 });
		}

		if (request.headers.has("if-match") && request.headers.get("if-match") !== existing?.etag) {
			return new Response("Contact was changed", { status: 412 });
		}

		const body = await readLimited(request, MAX_VCARD_BYTES);

		if (body === null) {
			return new Response("Contact is too large", { status: 413 });
		}

		try {
			const saved = await contacts.put(identity.accountId, resource, body);
			return new Response(null, {
				status: saved.created ? 201 : 204,
				headers: { ETag: saved.contact.etag, Location: `${at.book}${encodeURIComponent(resource)}` },
			});
		} catch (error) {
			if (error instanceof ContactError) {
				return new Response(error.message, { status: 400 });
			}

			throw error;
		}
	}

	if (resource && method === "DELETE") {
		const existing = await contacts.byResource(identity.accountId, resource);

		if (!existing) {
			return new Response("Not found", { status: 404 });
		}

		if (request.headers.has("if-match") && request.headers.get("if-match") !== existing.etag) {
			return new Response("Contact was changed", { status: 412 });
		}

		await contacts.delete(identity.accountId, resource);
		return new Response(null, { status: 204 });
	}

	return new Response("Method not allowed", { status: 405 });
}
