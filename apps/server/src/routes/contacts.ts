import type { Web } from "@rabbit-company/web";
import { validContactInput } from "@rabbitmail/protocol";
import { ContactError, type ContactRepository, type StoredContact } from "../database/contact-repository.ts";
import { currentAccount, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface ContactServices {
	contacts: ContactRepository;
}

function publicContact(contact: StoredContact) {
	return {
		id: contact.id,
		name: contact.name,
		emails: contact.emails,
		phones: contact.phones,
		organization: contact.organization,
		note: contact.note,
		updatedAt: contact.updatedAt,
	};
}

export function registerContactRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & ContactServices): void {
	app.get("/api/v1/contacts", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ contacts: (await services.contacts.list(account.id)).map(publicContact) }, 200, { "Cache-Control": "no-store" });
	});

	const save = (id: string | null) => async (context: Parameters<Parameters<Web["post"]>[1]>[0]) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const input = validContactInput(await requestBody(context));

		if (!input) {
			return context.json({ error: "Add a name, an email address or a phone number, and check that each address and number is valid" }, 400);
		}

		try {
			const contact = id === null ? await services.contacts.create(account.id, input) : await services.contacts.update(account.id, id, input);
			return contact ? context.json({ contact: publicContact(contact) }, id === null ? 201 : 200) : context.json({ error: "Contact not found" }, 404);
		} catch (error) {
			if (error instanceof ContactError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	};

	app.post("/api/v1/contacts", (context) => save(null)(context));
	app.put("/api/v1/contacts/:id", (context) => save(context.params.id ?? "")(context));

	app.delete("/api/v1/contacts/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const contact = await services.contacts.byId(account.id, context.params.id ?? "");

		if (!contact) {
			return context.json({ error: "Contact not found" }, 404);
		}

		await services.contacts.delete(account.id, contact.resourceName);
		return new Response(null, { status: 204 });
	});
}
