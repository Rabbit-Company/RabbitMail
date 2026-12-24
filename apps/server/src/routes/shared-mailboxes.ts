import type { Context, Web } from "@rabbit-company/web";
import type { DomainAccessRepository } from "../database/domain-access-repository.ts";
import type { DomainRepository } from "../database/domain-repository.ts";
import type { SharedMailbox } from "../database/shared-mailbox-repository.ts";
import { isSharedRole, SharedMailboxError, type SharedMailboxService } from "../services/shared-mailboxes.ts";
import {
	currentAccess,
	exactRecord,
	issuedSession,
	jsonRequest,
	originAllowed,
	requestBody,
	sessionToken,
	slotSessionCookie,
	type AuthRouteConfig,
	type AuthServices,
	type CurrentAccess,
} from "./auth.ts";

export interface SharedMailboxServices extends AuthServices {
	domainAccess?: DomainAccessRepository;
	domains?: DomainRepository;
}

type Authorize = (context: Context) => Promise<{ actor: string; response?: never } | { actor?: never; response: Response }>;

const NO_STORE = { "Cache-Control": "no-store" };

function view(shared: SharedMailbox) {
	return {
		id: shared.accountId,
		email: shared.email,
		displayName: shared.displayName,
		showMemberName: shared.showMemberName,
		createdBy: shared.createdBy,
		createdAt: shared.createdAt,
		members: shared.members.map((member) => ({
			id: member.accountId,
			email: member.email,
			displayName: member.displayName,
			role: member.role,
			addedBy: member.addedBy,
			createdAt: member.createdAt,
		})),
	};
}

async function guarded(context: Context, task: () => Promise<Response>): Promise<Response> {
	try {
		return await task();
	} catch (error) {
		if (error instanceof SharedMailboxError) {
			return context.json({ error: error.message }, error.status, NO_STORE);
		}

		throw error;
	}
}

function mutationRejected(context: Context, config: AuthRouteConfig): Response | null {
	if (!originAllowed(context, config)) {
		return context.json({ error: "Origin is not allowed" }, 403);
	}

	if (context.req.method !== "DELETE" && !jsonRequest(context)) {
		return context.json({ error: "Content-Type must be application/json" }, 415);
	}

	return null;
}

export function registerSharedMailboxManagement(
	app: Web,
	config: AuthRouteConfig,
	sharedMailboxes: SharedMailboxService,
	prefix: string,
	authorize: Authorize,
	domainName: (context: Context) => Promise<string | undefined>,
): void {
	const authorized = async (
		context: Context,
		mutation: boolean,
	): Promise<{ actor: string; domain: string | undefined; response?: never } | { response: Response }> => {
		const rejected = mutation ? mutationRejected(context, config) : null;

		if (rejected) {
			return { response: rejected };
		}

		const authorization = await authorize(context);

		if (authorization.response) {
			return { response: authorization.response };
		}

		return { actor: authorization.actor, domain: await domainName(context) };
	};

	app.get(prefix, async (context) => {
		const authorization = await authorized(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json({ sharedMailboxes: (await sharedMailboxes.list(authorization.domain)).map(view) }, 200, NO_STORE);
	});

	app.post(prefix, async (context) => {
		const authorization = await authorized(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["email", "displayName"]);

		if (!body || typeof body.email !== "string" || typeof body.displayName !== "string" || body.displayName.length > 200) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const email = body.email;
		const displayName = body.displayName;
		return guarded(context, async () => {
			const shared = await sharedMailboxes.create({
				email,
				createdBy: authorization.actor,
				displayName,
				...(authorization.domain && { domainName: authorization.domain }),
			});
			return context.json({ sharedMailbox: view(shared) }, 201, NO_STORE);
		});
	});

	app.put(`${prefix}/:sharedId`, async (context) => {
		const authorization = await authorized(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["showMemberName"]);

		if (!body || typeof body.showMemberName !== "boolean") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const show = body.showMemberName;
		return guarded(context, async () =>
			context.json({ sharedMailbox: view(await sharedMailboxes.setShowMemberName(context.params.sharedId ?? "", show, authorization.domain)) }, 200, NO_STORE),
		);
	});

	app.post(`${prefix}/:sharedId/members`, async (context) => {
		const authorization = await authorized(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["email", "role"]);

		if (!body || typeof body.email !== "string" || body.email.length > 320 || !isSharedRole(body.role)) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const email = body.email;
		const role = body.role;
		return guarded(context, async () =>
			context.json(
				{ sharedMailbox: view(await sharedMailboxes.addMember(context.params.sharedId ?? "", email, role, authorization.actor, authorization.domain)) },
				200,
				NO_STORE,
			),
		);
	});

	app.delete(`${prefix}/:sharedId/members/:memberId`, async (context) => {
		const authorization = await authorized(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		return guarded(context, async () =>
			context.json(
				{ sharedMailbox: view(await sharedMailboxes.removeMember(context.params.sharedId ?? "", context.params.memberId ?? "", authorization.domain)) },
				200,
				NO_STORE,
			),
		);
	});
}

export function registerSharedMailboxRoutes(app: Web, config: AuthRouteConfig, services: SharedMailboxServices): void {
	const sharedMailboxes = services.sharedMailboxes;

	if (!sharedMailboxes) {
		return;
	}

	const own = async (context: Context, mutation: boolean): Promise<CurrentAccess | Response> => {
		const rejected = mutation ? mutationRejected(context, config) : null;

		if (rejected) {
			return rejected;
		}

		const access = await currentAccess(context, services);

		if (!access) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return access.delegate ? context.json({ error: "Open your own mailbox to do this" }, 403) : access;
	};

	app.get("/api/v1/shared-mailboxes", async (context) => {
		const access = await own(context, false);

		if (access instanceof Response) {
			return access;
		}

		return context.json({ sharedMailboxes: await sharedMailboxes.memberships(access.account.id) }, 200, NO_STORE);
	});

	app.post("/api/v1/shared-mailboxes/:sharedId/session", async (context) => {
		const access = await own(context, true);

		if (access instanceof Response) {
			return access;
		}

		const body = exactRecord(await requestBody(context), ["slot"]);

		if (!body || typeof body.slot !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const cookie = slotSessionCookie("", config, body.slot);

		if (!cookie) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const slot = body.slot;
		return guarded(context, async () => {
			const session = await sharedMailboxes.openSession(access.account.id, context.params.sharedId ?? "", sessionToken(context.req) ?? "");
			const issued = issuedSession(context, session);
			return context.json({ sessionExpiresAt: issued.sessionExpiresAt, ...(issued.sessionToken && { sharedSessionToken: issued.sessionToken }) }, 200, {
				...NO_STORE,
				"Set-Cookie": slotSessionCookie(session.token, config, slot)!,
			});
		});
	});

	app.put("/api/v1/shared-mailboxes/:sharedId/notifications", async (context) => {
		const access = await own(context, true);

		if (access instanceof Response) {
			return access;
		}

		const body = exactRecord(await requestBody(context), ["notify"]);

		if (!body || typeof body.notify !== "boolean") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const notify = body.notify;
		return guarded(context, async () => {
			await sharedMailboxes.setNotify(access.account.id, context.params.sharedId ?? "", notify);
			return context.json({ notify }, 200, NO_STORE);
		});
	});

	app.get("/api/v1/shared-mailbox/activity", async (context) => {
		const access = await currentAccess(context, services);

		if (!access) {
			return context.json({ error: "Authentication required" }, 401);
		}

		if (!(await sharedMailboxes.isShared(access.account.id))) {
			return context.json({ error: "This is not a shared mailbox" }, 404);
		}

		return context.json(await sharedMailboxes.activity(access.account.id), 200, NO_STORE);
	});

	const domainAccess = services.domainAccess;
	const domains = services.domains;

	if (!domainAccess || !domains) {
		return;
	}

	registerSharedMailboxManagement(
		app,
		config,
		sharedMailboxes,
		"/api/v1/domains/:id/shared-mailboxes",
		async (context) => {
			const access = await currentAccess(context, services);

			if (!access || access.delegate) {
				return { response: context.json({ error: "Authentication required" }, 401) };
			}

			if (!(await domainAccess.isManager(context.params.id ?? "", access.account.id))) {
				return { response: context.json({ error: "Domain manager access is required" }, 403) };
			}

			return { actor: access.account.email };
		},
		async (context) => (await domains.findById(context.params.id ?? ""))?.name ?? "\u0000",
	);
}
