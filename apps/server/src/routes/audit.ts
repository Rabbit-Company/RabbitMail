import type { Context, Web } from "@rabbit-company/web";
import { getClientIp } from "@rabbit-company/web-middleware/ip-extract";
import type { AccountRepository } from "../database/account-repository.ts";
import type { AdministratorRepository, AdministratorSessionRepository } from "../database/administrator-repository.ts";
import type { DomainRepository } from "../database/domain-repository.ts";
import type { SessionRepository } from "../database/session-repository.ts";
import type { AuditActorKind } from "../database/security-log-repository.ts";
import { routedPath } from "../services/routed-path.ts";
import type { SecurityLog } from "../services/security-log.ts";
import { bearerToken, type AdminTokenService } from "../services/admin-tokens.ts";
import { signedInAdministrator } from "./admin.ts";
import { currentAccount } from "./auth.ts";

export interface AuditServices {
	securityLog: SecurityLog;
	accounts: AccountRepository;
	sessions: SessionRepository;
	administrators?: AdministratorRepository;
	administratorSessions?: AdministratorSessionRepository;
	domains?: DomainRepository;
	adminTokens?: AdminTokenService;
}

type Lookup = { mailbox(id: string): Promise<string>; domain(id: string): Promise<string> };
type Target = (params: string[], lookup: Lookup, request: Request) => Promise<string> | string;
type Created = (body: Record<string, unknown>) => unknown;

interface AuditRule {
	method: "POST" | "PUT" | "DELETE";
	pattern: RegExp;
	action: string;
	target?: Target;
	created?: Created;
}

const SEGMENT = "([^/]+)";
const mailbox: Target = ([id], lookup) => lookup.mailbox(id ?? "");
const domain: Target = ([id], lookup) => lookup.domain(id ?? "");
const second: Target = ([, value]) => value ?? "";
const sharedMember: Target = async ([shared, member], lookup) => `${await lookup.mailbox(shared ?? "")} ${await lookup.mailbox(member ?? "")}`.trim();
const sharedAdded: Target = async ([shared], lookup, request) => {
	const body: unknown = await request
		.clone()
		.json()
		.catch(() => null);
	const email =
		typeof body === "object" && body !== null && typeof (body as Record<string, unknown>).email === "string"
			? ((body as Record<string, unknown>).email as string).slice(0, 320)
			: "";
	return `${await lookup.mailbox(shared ?? "")} ${email}`.trim();
};
const queued: Target = async (_params, _lookup, request) => {
	const body: unknown = await request
		.clone()
		.json()
		.catch(() => null);
	const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};

	if (typeof record.domain === "string") {
		return `All to ${record.domain.slice(0, 253)}`;
	}

	if (Array.isArray(record.ids)) {
		return record.ids.length === 1 ? "1 delivery" : `${record.ids.length} deliveries`;
	}

	return record.all === true ? "Everything waiting" : "";
};
const sharedRules = (prefix: string, offset: number): AuditRule[] => {
	const shift =
		(target: Target): Target =>
		(params, lookup, request) =>
			target(params.slice(offset), lookup, request);
	return [
		rule("POST", prefix, "Added a shared mailbox", { created: inside("sharedMailbox", "email") }),
		rule("PUT", `${prefix}/:sharedId`, "Changed a shared mailbox", { target: shift(mailbox) }),
		rule("POST", `${prefix}/:sharedId/members`, "Added a shared mailbox member", { target: shift(sharedAdded) }),
		rule("DELETE", `${prefix}/:sharedId/members/:memberId`, "Removed a shared mailbox member", { target: shift(sharedMember) }),
	];
};
const inside =
	(key: string, field: string): Created =>
	(body) => {
		const value = body[key];
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[field] : undefined;
	};

function rule(method: AuditRule["method"], path: string, action: string, options: { target?: Target; created?: Created } = {}): AuditRule {
	return { method, pattern: new RegExp(`^${path.replace(/:[a-zA-Z]+/gu, SEGMENT)}$`, "u"), action, ...options };
}

const ADMIN_RULES: AuditRule[] = [
	rule("PUT", "/api/v1/admin/credentials", "Changed the administrator sign-in"),
	rule("POST", "/api/v1/admin/two-factor/confirm", "Turned on two-factor sign-in"),
	rule("POST", "/api/v1/admin/two-factor/disable", "Turned off two-factor sign-in"),
	rule("POST", "/api/v1/admin/two-factor/recovery-codes", "Created new recovery codes"),
	rule("POST", "/api/v1/admin/mailboxes", "Added a mailbox", { created: (body) => inside("mailbox", "email")(body) ?? inside("invitation", "email")(body) }),
	rule("PUT", "/api/v1/admin/mailboxes/:id/limits", "Changed mailbox limits", { target: mailbox }),
	rule("PUT", "/api/v1/admin/mailboxes/:id/status", "Turned a mailbox on or off", { target: mailbox }),
	rule("POST", "/api/v1/admin/mailboxes/:id/password", "Reset a mailbox password", { target: mailbox }),
	rule("POST", "/api/v1/admin/mailboxes/:id/aliases", "Added an alias", { target: mailbox }),
	rule("DELETE", "/api/v1/admin/mailboxes/:id/aliases/:address", "Removed an alias", { target: second }),
	rule("POST", "/api/v1/admin/mailboxes/:id/two-factor/disable", "Turned off two-factor sign-in of a mailbox", { target: mailbox }),
	rule("DELETE", "/api/v1/admin/mailboxes/:id", "Deleted a mailbox", { target: mailbox }),
	rule("PUT", "/api/v1/admin/settings", "Changed server settings"),
	rule("DELETE", "/api/v1/admin/invitations/:id", "Revoked a mailbox invitation"),
	rule("POST", "/api/v1/admin/domain-setups", "Created a domain setup invitation"),
	rule("DELETE", "/api/v1/admin/domain-setups/:id", "Revoked a domain setup invitation"),
	rule("POST", "/api/v1/admin/domains", "Added a domain", { created: inside("domain", "name") }),
	rule("PUT", "/api/v1/admin/domains/:id/catch-all", "Changed the catch-all mailbox", { target: domain }),
	rule("POST", "/api/v1/admin/domains/:id/alternatives", "Added an alternative domain", { target: domain }),
	rule("POST", "/api/v1/admin/domains/:id/alternatives/:name/verify", "Verified an alternative domain", { target: second }),
	rule("DELETE", "/api/v1/admin/domains/:id/alternatives/:name", "Removed an alternative domain", { target: second }),
	rule("PUT", "/api/v1/admin/domains/:id/mta-sts", "Changed MTA-STS", { target: domain }),
	rule("PUT", "/api/v1/admin/domains/:id/dane/:hostname", "Changed DANE", { target: domain }),
	rule("PUT", "/api/v1/admin/domains/:id", "Changed domain limits", { target: domain }),
	rule("POST", "/api/v1/admin/domains/:id/verify", "Verified a domain", { target: domain }),
	rule("POST", "/api/v1/admin/domains/:id/manager-invitations", "Invited a domain manager", { target: domain }),
	rule("DELETE", "/api/v1/admin/domain-manager-invitations/:id", "Revoked a domain manager invitation"),
	rule("DELETE", "/api/v1/admin/domains/:id", "Deleted a domain", { target: domain }),
	rule("POST", "/api/v1/admin/licenses", "Created a license"),
	rule("DELETE", "/api/v1/admin/licenses/:id", "Revoked a license"),
	rule("PUT", "/api/v1/admin/edges/settings", "Changed edge server settings"),
	rule("POST", "/api/v1/admin/edges", "Added an edge server", { created: inside("edge", "name") }),
	rule("DELETE", "/api/v1/admin/edges/:id", "Removed an edge server"),
	rule("PUT", "/api/v1/admin/spam", "Changed spam settings"),
	rule("POST", "/api/v1/admin/mail-apps/certificate", "Requested a certificate for mail apps"),
	rule("POST", "/api/v1/admin/web-certificates/retry", "Tried the web certificates again"),
	rule("PUT", "/api/v1/admin/relay", "Changed the outgoing mail relay"),
	rule("PUT", "/api/v1/admin/metrics", "Changed metrics settings"),
	rule("POST", "/api/v1/admin/webhooks", "Added a server webhook"),
	rule("DELETE", "/api/v1/admin/webhooks/:id", "Removed a server webhook"),
	rule("POST", "/api/v1/admin/passkeys", "Added a passkey for the console"),
	rule("DELETE", "/api/v1/admin/passkeys/:id", "Removed a passkey for the console"),
	rule("POST", "/api/v1/admin/sso/providers", "Added a sign-in provider", { created: inside("provider", "name") }),
	rule("PUT", "/api/v1/admin/sso/providers/:id", "Changed a sign-in provider", { created: inside("provider", "name") }),
	rule("DELETE", "/api/v1/admin/sso/providers/:id", "Removed a sign-in provider"),
	rule("DELETE", "/api/v1/admin/sso/identities/:id", "Removed a linked sign-in for the console"),
	rule("POST", "/api/v1/admin/metrics/token", "Created a new metrics token"),
	rule("POST", "/api/v1/admin/api-tokens", "Created an API token", { created: inside("token", "name") }),
	rule("DELETE", "/api/v1/admin/api-tokens/:id", "Revoked an API token", { created: inside("token", "name") }),
	rule("POST", "/api/v1/admin/queue/retry", "Retried queued mail", { target: queued }),
	rule("POST", "/api/v1/admin/queue/remove", "Removed mail from the queue", { target: queued }),
	...sharedRules("/api/v1/admin/shared-mailboxes", 0),
];

const ACCOUNT_RULES: AuditRule[] = [
	rule("POST", "/api/v1/domains/:id/verify", "Verified a domain", { target: domain }),
	rule("POST", "/api/v1/domains/:id/accounts", "Added a mailbox", { created: inside("account", "email") }),
	rule("PUT", "/api/v1/domains/:id/accounts/:accountId/status", "Turned a mailbox on or off", { target: ([, id], lookup) => lookup.mailbox(id ?? "") }),
	rule("PUT", "/api/v1/domains/:id/accounts/:accountId/limits", "Changed mailbox limits", { target: ([, id], lookup) => lookup.mailbox(id ?? "") }),
	rule("POST", "/api/v1/domains/:id/invitations", "Invited a mailbox", { created: inside("invitation", "email") }),
	rule("DELETE", "/api/v1/domains/:id/invitations/:invitationId", "Revoked a mailbox invitation", { target: domain }),
	rule("POST", "/api/v1/licenses/redeem", "Redeemed a license"),
	rule("POST", "/api/v1/domain-manager-invitations/redeem", "Became a domain manager"),
	rule("POST", "/api/v1/api-keys", "Created an API key", { created: inside("apiKey", "label") }),
	rule("POST", "/api/v1/auth/passkeys", "Added a passkey", { created: inside("passkey", "label") }),
	rule("DELETE", "/api/v1/auth/passkeys/:id", "Removed a passkey"),
	rule("DELETE", "/api/v1/auth/sso/identities/:id", "Removed a linked sign-in"),
	rule("DELETE", "/api/v1/api-keys/:id", "Removed an API key"),
	...sharedRules("/api/v1/domains/:id/shared-mailboxes", 1),
];

function matching(rules: AuditRule[], method: string, path: string): { rule: AuditRule; params: string[] } | null {
	for (const candidate of rules) {
		const match = candidate.method === method ? candidate.pattern.exec(path) : null;

		if (match) {
			return { rule: candidate, params: match.slice(1) };
		}
	}

	return null;
}

export function adminAuditAction(method: string, path: string): string | null {
	return matching(ADMIN_RULES, method.toUpperCase(), path)?.rule.action ?? null;
}

async function createdTarget(response: Response, created: Created | undefined): Promise<string> {
	if (!created || !response.headers.get("content-type")?.includes("json")) {
		return "";
	}

	try {
		const body: unknown = await response.clone().json();
		const value = typeof body === "object" && body !== null ? created(body as Record<string, unknown>) : undefined;
		return typeof value === "string" ? value : "";
	} catch {
		return "";
	}
}

export function registerAuditTrail(app: Web, services: AuditServices): void {
	const lookup: Lookup = {
		mailbox: async (id) => (await services.accounts.findById(id).catch(() => null))?.email ?? "",
		domain: async (id) => (await services.domains?.findById(id).catch(() => null))?.name ?? "",
	};

	const trail =
		(rules: AuditRule[], actorKind: AuditActorKind, actor: (context: Context) => Promise<string | null>) =>
		async (context: Context, next: () => Promise<Response | void>) => {
			const matched = matching(rules, context.req.method.toUpperCase(), routedPath(context.req));

			if (!matched) {
				return next();
			}

			const who = await actor(context).catch(() => null);

			if (!who) {
				return next();
			}

			const before = matched.rule.target ? await matched.rule.target(matched.params, lookup, context.req) : "";
			const response = await next();

			if (response && response.status >= 200 && response.status < 300) {
				const target = before || (await createdTarget(response, matched.rule.created));
				await services.securityLog.audit({ actorKind, actor: who, action: matched.rule.action, target, address: getClientIp(context) ?? "" });
			}

			return response;
		};

	const { administrators, administratorSessions, adminTokens } = services;

	if (administrators && administratorSessions) {
		app.use(
			"/api/v1/admin/*",
			trail(ADMIN_RULES, "administrator", async (context) => {
				if (bearerToken(context.req) !== null) {
					const check = adminTokens ? await adminTokens.authorize(context.req, getClientIp(context) ?? "") : null;
					return check?.ok ? `API token ${check.token.name}` : null;
				}

				return (await signedInAdministrator(context.req, { administrators, administratorSessions }))?.email ?? null;
			}),
		);
	}

	const accountActor = async (context: Context) => (await currentAccount(context, services))?.email ?? null;

	for (const path of [
		"/api/v1/domains/*",
		"/api/v1/licenses/*",
		"/api/v1/domain-manager-invitations/*",
		"/api/v1/api-keys",
		"/api/v1/api-keys/*",
		"/api/v1/auth/passkeys",
		"/api/v1/auth/passkeys/*",
		"/api/v1/auth/sso/identities/*",
	]) {
		app.use(path, trail(ACCOUNT_RULES, "account", accountActor));
	}
}
