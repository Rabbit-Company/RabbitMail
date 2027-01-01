import type { Context, Web } from "@rabbit-company/web";
import type { Account, AccountRepository } from "../database/account-repository.ts";
import type { SessionRepository } from "../database/session-repository.ts";
import type { AccountRemover } from "../services/account-removal.ts";
import { InvalidVaultKeyError, type VaultKeyRepository } from "../database/vault-key-repository.ts";
import type { InvitationRepository } from "../database/invitation-repository.ts";
import type { MailboxRepository } from "../database/mailbox-repository.ts";
import type { ServerSettingsRepository } from "../database/server-settings-repository.ts";
import { InvalidDomainSetupInvitationError, type DomainSetupRepository } from "../database/domain-setup-repository.ts";
import { DomainAlreadyExistsError } from "../database/domain-repository.ts";
import {
	DomainAccountExistsError,
	DomainAccountLimitError,
	InvalidDomainInvitationError,
	InvalidDomainLicenseError,
	type DomainAccessRepository,
} from "../database/domain-access-repository.ts";
import { getClientIp } from "@rabbit-company/web-middleware/ip-extract";
import { routedPath } from "../services/routed-path.ts";
import type { SecurityLog } from "../services/security-log.ts";
import type { SharedRole } from "../database/session-repository.ts";
import type { SharedMailboxService } from "../services/shared-mailboxes.ts";
import type { TurnstileAction, TurnstileVerifier } from "../services/turnstile.ts";
import type { PasskeyService } from "../services/passkeys.ts";
import { registerPasskeyRoutes } from "./passkeys.ts";
import { registerSsoOwnerRoutes } from "./sso.ts";
import type { SingleSignOn } from "../services/single-sign-on.ts";
import { sessionTokenHash } from "../database/session-repository.ts";
import {
	TwoFactorAlreadyEnabledError,
	TwoFactorNotPendingError,
	type AccountTwoFactorRepository,
	type TwoFactorCheck,
} from "../database/two-factor-repository.ts";

const SESSION_COOKIE = "rabbitmail_session";
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

export const SESSION_MODE_HEADER = "RabbitMail-Session";
export const SESSION_SLOT_HEADER = "RabbitMail-Slot";
export const DEVICE_HEADER = "RabbitMail-Device";
const SESSION_SLOT_PATTERN = /^[a-z0-9]{8,32}$/;
const MAX_OTHER_SESSIONS = 20;
export const NATIVE_APP_ORIGINS = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];

export interface AuthServices {
	accounts: AccountRepository;
	sessions: SessionRepository;
	turnstile?: TurnstileVerifier;
	invitations?: InvitationRepository;
	mailboxes?: MailboxRepository;
	serverSettings?: ServerSettingsRepository;
	domainAccess?: DomainAccessRepository;
	domainSetups?: DomainSetupRepository;
	vaultKeys?: VaultKeyRepository;
	accountRemoval?: AccountRemover;
	sharedMailboxes?: SharedMailboxService;
	accountTwoFactor?: AccountTwoFactorRepository;
	securityLog?: SecurityLog;
	passkeys?: PasskeyService;
	sso?: SingleSignOn;
}

export interface AuthRouteConfig {
	allowedOrigins: string[];
	sessionCookieSecure: boolean;
	sessionCookieSameSite: "Lax" | "None" | "Strict";
	registrationRequiresInvite?: boolean;
	defaultStorageLimitBytes?: number;
	freeMonthlySendLimit?: number;
}

interface Credentials {
	email: string;
	authenticationPassword: string;
	code?: string;
}

export function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}

	const record = value as Record<string, unknown>;
	const actual = Object.keys(record);

	if (actual.some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(record, key))) {
		return null;
	}

	return record;
}

function credentials(value: unknown): Credentials | null {
	const body = exactRecord(value, ["email", "authenticationPassword"]) ?? exactRecord(value, ["email", "authenticationPassword", "code"]);

	if (
		!body ||
		typeof body.email !== "string" ||
		typeof body.authenticationPassword !== "string" ||
		(body.code !== undefined && typeof body.code !== "string")
	) {
		return null;
	}

	return {
		email: body.email,
		authenticationPassword: body.authenticationPassword,
		...(typeof body.code === "string" && { code: body.code }),
	};
}

function twoFactorFailure(context: Context, check: Exclude<TwoFactorCheck, "accepted">): Response {
	return check === "locked"
		? context.json({ error: "Too many incorrect codes, try again in 15 minutes", twoFactorRequired: true }, 429)
		: context.json({ error: "The code is incorrect", twoFactorRequired: true }, 401);
}

function sessionCookieName(request: Request): string {
	const slot = request.headers.get(SESSION_SLOT_HEADER)?.trim() ?? "";
	return SESSION_SLOT_PATTERN.test(slot) ? `${SESSION_COOKIE}_${slot}` : SESSION_COOKIE;
}

function cookieValue(request: Request): string | null {
	const header = request.headers.get("cookie");

	if (!header) {
		return null;
	}

	const cookieName = sessionCookieName(request);

	for (const part of header.split(";")) {
		const [name, ...value] = part.trim().split("=");

		if (name === cookieName) {
			return value.join("=") || null;
		}
	}

	return null;
}

function bearerToken(request: Request): string | null {
	const header = request.headers.get("authorization");

	if (!header) {
		return null;
	}

	const match = /^Bearer (\S+)$/i.exec(header.trim());
	return match && SESSION_TOKEN_PATTERN.test(match[1]!) ? match[1]! : null;
}

export function sessionToken(request: Request): string | null {
	return bearerToken(request) ?? cookieValue(request);
}

export function otherSessionCookies(request: Request): Array<{ slot: string; token: string }> {
	const header = request.headers.get("cookie");

	if (!header || bearerToken(request)) {
		return [];
	}

	const own = sessionCookieName(request);
	const found: Array<{ slot: string; token: string }> = [];

	for (const part of header.split(";")) {
		const [name, ...value] = part.trim().split("=");
		const token = value.join("=");
		const slot = name === SESSION_COOKIE ? "" : name?.startsWith(`${SESSION_COOKIE}_`) ? name.slice(SESSION_COOKIE.length + 1) : null;

		if (slot !== null && name !== own && (slot === "" || SESSION_SLOT_PATTERN.test(slot)) && SESSION_TOKEN_PATTERN.test(token)) {
			found.push({ slot, token });
		}
	}

	return found.slice(0, MAX_OTHER_SESSIONS);
}

function wantsSessionToken(context: Context): boolean {
	return context.req.headers.get(SESSION_MODE_HEADER)?.toLowerCase() === "token";
}

export function issuedSession(context: Context, session: { token: string; expiresAt: string }): { sessionExpiresAt: string; sessionToken?: string } {
	return wantsSessionToken(context) ? { sessionExpiresAt: session.expiresAt, sessionToken: session.token } : { sessionExpiresAt: session.expiresAt };
}

export function sessionCookie(token: string, config: AuthRouteConfig, request: Request): string {
	return namedSessionCookie(sessionCookieName(request), token, config);
}

export function slotSessionCookie(token: string, config: AuthRouteConfig, slot: string): string | null {
	return SESSION_SLOT_PATTERN.test(slot) ? namedSessionCookie(`${SESSION_COOKIE}_${slot}`, token, config) : null;
}

function namedSessionCookie(name: string, token: string, config: AuthRouteConfig): string {
	const attributes = [`${name}=${token}`, "Path=/", "HttpOnly", `SameSite=${config.sessionCookieSameSite}`, `Max-Age=${SESSION_MAX_AGE}`];

	if (config.sessionCookieSecure) {
		attributes.push("Secure");
	}

	return attributes.join("; ");
}

function expiredCookie(config: AuthRouteConfig, request: Request): string {
	const attributes = [`${sessionCookieName(request)}=`, "Path=/", "HttpOnly", `SameSite=${config.sessionCookieSameSite}`, "Max-Age=0"];

	if (config.sessionCookieSecure) {
		attributes.push("Secure");
	}

	return attributes.join("; ");
}

export async function publicAccount(account: Account, services: AuthServices): Promise<Record<string, unknown>> {
	return {
		id: account.id,
		email: account.email,
		displayName: account.displayName ?? "",
		mode: (await services.vaultKeys?.mode(account.id)) ?? "zero-access",
		vaultRegistration: account.vaultRegistration,
		createdAt: account.createdAt,
		updatedAt: account.updatedAt,
	};
}

export function jsonRequest(context: Context): boolean {
	return context.req.headers.get("content-type")?.toLowerCase().includes("application/json") ?? false;
}

export function originAllowed(context: Context, config: AuthRouteConfig): boolean {
	const origin = context.req.headers.get("origin");

	if (!origin || config.allowedOrigins.includes(origin)) {
		return true;
	}

	try {
		return new URL(origin).host === context.req.headers.get("host");
	} catch {
		return false;
	}
}

export function withoutTurnstileToken(value: unknown): { value: unknown; token: unknown } {
	if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, "turnstileToken")) {
		const { turnstileToken, ...rest } = value as Record<string, unknown>;
		return { value: rest, token: turnstileToken };
	}

	return { value, token: undefined };
}

export async function turnstileRejection(
	context: Context,
	verifier: TurnstileVerifier | undefined,
	token: unknown,
	action: TurnstileAction,
): Promise<Response | null> {
	if (!verifier) {
		return null;
	}

	const result = await verifier.verify(token, action, new URL(context.req.url).hostname, getClientIp(context));

	if (result === "valid") {
		return null;
	}

	return result === "unavailable"
		? context.json({ error: "The check that you are not a robot is unavailable. Try again in a moment", turnstileRequired: true }, 503)
		: context.json({ error: "The check that you are not a robot did not pass. Try again", turnstileRequired: true }, 403);
}

export async function requestBody(context: Context): Promise<unknown> {
	try {
		return await context.req.json();
	} catch {
		return undefined;
	}
}

export const BODY_TOO_LARGE = Symbol("body too large");

export async function limitedRequestBody(context: Context, maxBytes: number): Promise<unknown> {
	const declared = Number(context.req.headers.get("Content-Length") ?? Number.NaN);

	if (Number.isFinite(declared) && declared > maxBytes) {
		return BODY_TOO_LARGE;
	}

	const body = context.req.body;

	if (!body) {
		return undefined;
	}

	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	while (true) {
		const { done, value } = await reader.read();

		if (done) {
			break;
		}

		total += value.byteLength;

		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return BODY_TOO_LARGE;
		}

		chunks.push(value);
	}

	try {
		return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
	} catch {
		return undefined;
	}
}

export interface SessionDelegate {
	memberId: string;
	role: SharedRole;
}

export interface CurrentAccess {
	account: Account;
	delegate: SessionDelegate | null;
}

const ROLE_RANK: Record<SharedRole, number> = { read: 0, reply: 1, manage: 2 };

const DELEGATED_ROUTES: Array<{ methods: string[]; pattern: RegExp; role: SharedRole }> = [
	{ methods: ["GET"], pattern: /^\/api\/v1\/auth\/(?:me|vault-key)$/u, role: "read" },
	{ methods: ["POST"], pattern: /^\/api\/v1\/mailbox\/(?:delete|empty-trash)$/u, role: "reply" },
	{ methods: ["DELETE"], pattern: /^\/api\/v1\/vault\/objects\/[^/]+$/u, role: "reply" },
	{ methods: ["POST"], pattern: /^\/api\/v1\/vault\/objects$/u, role: "reply" },
	{ methods: ["GET", "POST", "PUT", "DELETE"], pattern: /^\/api\/v1\/mailbox(?:\/.*)?$/u, role: "read" },
	{ methods: ["GET", "PUT"], pattern: /^\/api\/v1\/vault\/objects(?:\/.*)?$/u, role: "read" },
	{ methods: ["POST"], pattern: /^\/api\/v1\/vault\/summaries$/u, role: "read" },
	{ methods: ["GET", "POST"], pattern: /^\/api\/v1\/sender-icons$/u, role: "read" },
	{ methods: ["GET"], pattern: /^\/api\/v1\/(?:events|settings\/signature|mail\/native|filter-rules|shared-mailbox\/activity)$/u, role: "read" },
	{ methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], pattern: /^\/api\/v1\/mail\/(?:send|drafts|scheduled)(?:\/.*)?$/u, role: "reply" },
	{ methods: ["GET", "POST"], pattern: /^\/api\/v1\/(?:openpgp\/lookup|unsubscribe)$/u, role: "reply" },
	{ methods: ["GET", "POST", "PUT", "DELETE"], pattern: /^\/api\/v1\/(?:filter-rules|mail-rules)(?:\/.*)?$/u, role: "manage" },
	{ methods: ["PUT"], pattern: /^\/api\/v1\/(?:settings\/signature|auth\/profile)$/u, role: "manage" },
	{ methods: ["GET"], pattern: /^\/api\/v1\/labels$/u, role: "read" },
	{ methods: ["POST", "PUT", "DELETE"], pattern: /^\/api\/v1\/labels(?:\/[^/]+)?$/u, role: "manage" },
];

export function delegatedRouteAllowed(method: string, path: string, role: SharedRole): boolean {
	const route = DELEGATED_ROUTES.find((candidate) => candidate.methods.includes(method) && candidate.pattern.test(path));
	return route !== undefined && ROLE_RANK[role] >= ROLE_RANK[route.role];
}

export async function currentAccess(context: Context, services: AuthServices): Promise<CurrentAccess | null> {
	const token = sessionToken(context.req);

	if (!token) {
		return null;
	}

	const session = await services.sessions.resolveSession(token);

	if (!session || !(await services.accounts.isEnabled(session.accountId))) {
		return null;
	}

	if (session.delegate && !delegatedRouteAllowed(context.req.method.toUpperCase(), routedPath(context.req), session.delegate.role)) {
		return null;
	}

	const account = await services.accounts.findById(session.accountId);
	return account ? { account, delegate: session.delegate } : null;
}

export async function currentAccount(context: Context, services: AuthServices): Promise<Account | null> {
	return (await currentAccess(context, services))?.account ?? null;
}

async function signedInDevice(context: Context, services: AuthServices, account: Account): Promise<string | null> {
	if (!services.securityLog) {
		return null;
	}

	return services.securityLog.webSignIn(account, {
		device: context.req.headers.get(DEVICE_HEADER),
		userAgent: context.req.headers.get("user-agent"),
		address: getClientIp(context),
	});
}

export function registerAuthRoutes(app: Web, config: AuthRouteConfig, services: AuthServices): void {
	const twoFactorEnabled = async (accountId: string) => Boolean(services.accountTwoFactor && (await services.accountTwoFactor.enabled(accountId)));

	const confirmIdentity = async (context: Context, accountId: string, fields: string[]): Promise<Response | null> => {
		const body = exactRecord(await requestBody(context), fields);

		if (!body || fields.some((field) => typeof body[field] !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (!(await services.accounts.verifyPassword(accountId, body.password as string))) {
			return context.json({ error: "Password is incorrect" }, 403);
		}

		if (fields.includes("code") && services.accountTwoFactor) {
			const check = await services.accountTwoFactor.verify(accountId, body.code as string);

			if (check !== "accepted") {
				return twoFactorFailure(context, check);
			}
		}

		return null;
	};

	const signedInMutation = async (context: Context): Promise<{ account: Account; response?: never } | { account?: never; response: Response }> => {
		if (!originAllowed(context, config)) {
			return { response: context.json({ error: "Origin is not allowed" }, 403) };
		}

		if (!jsonRequest(context)) {
			return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
		}

		const account = await currentAccount(context, services);
		return account ? { account } : { response: context.json({ error: "Authentication required" }, 401) };
	};

	const completeSignIn = async (
		context: Context,
		account: Account,
		after?: (session: { token: string; expiresAt: string }) => Promise<void>,
	): Promise<Response> => {
		const session = await services.sessions.create(account.id);
		await after?.(session);
		const device = await signedInDevice(context, services, account);

		return context.json({ account: await publicAccount(account, services), ...issuedSession(context, session), ...(device && { device }) }, 200, {
			"Cache-Control": "no-store",
			"Set-Cookie": sessionCookie(session.token, config, context.req),
		});
	};

	if (services.passkeys) {
		registerPasskeyRoutes<Account>(app, {
			prefix: "/api/v1/auth/passkeys",
			kind: "account",
			passkeys: services.passkeys,
			signedIn: async (context) => {
				const account = await currentAccount(context, services);
				return account ? { owner: account } : { response: context.json({ error: "Authentication required" }, 401) };
			},
			signedInMutation: async (context, json) => {
				if (!originAllowed(context, config)) {
					return { response: context.json({ error: "Origin is not allowed" }, 403) };
				}

				if (json && !jsonRequest(context)) {
					return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
				}

				const account = await currentAccount(context, services);
				return account ? { owner: account } : { response: context.json({ error: "Authentication required" }, 401) };
			},
			ownerOf: (account) => ({ kind: "account", id: account.id }),
			names: (account) => ({ name: account.email, displayName: account.displayName || account.email }),
			confirmIdentity: async (context, account) =>
				confirmIdentity(context, account.id, (await twoFactorEnabled(account.id)) ? ["password", "code"] : ["password"]),
			preflight: (context) => {
				if (!originAllowed(context, config)) {
					return context.json({ error: "Origin is not allowed" }, 403);
				}

				return jsonRequest(context) ? null : context.json({ error: "Content-Type must be application/json" }, 415);
			},
			resolve: async (passkey) => {
				if (
					passkey.owner.kind !== "account" ||
					!(await services.accounts.isEnabled(passkey.owner.id)) ||
					(await services.sharedMailboxes?.isShared(passkey.owner.id))
				) {
					return null;
				}

				return await services.accounts.findById(passkey.owner.id);
			},
			completeSignIn,
			failedSignIn: (context, account) => services.securityLog?.failure(account.email, "web", getClientIp(context)),
			added: async (context, account, passkey) =>
				services.securityLog?.passkeyAdded(account, passkey.label, { userAgent: context.req.headers.get("user-agent"), address: getClientIp(context) }),
		});
	}

	if (services.sso) {
		registerSsoOwnerRoutes<Account>(app, {
			prefix: "/api/v1/auth/sso",
			kind: "account",
			sso: services.sso,
			cookie: config,
			signedIn: async (context) => {
				const account = await currentAccount(context, services);
				return account ? { owner: account } : { response: context.json({ error: "Authentication required" }, 401) };
			},
			signedInMutation: async (context, json) => {
				if (!originAllowed(context, config)) {
					return { response: context.json({ error: "Origin is not allowed" }, 403) };
				}

				if (json && !jsonRequest(context)) {
					return { response: context.json({ error: "Content-Type must be application/json" }, 415) };
				}

				const account = await currentAccount(context, services);
				return account ? { owner: account } : { response: context.json({ error: "Authentication required" }, 401) };
			},
			preflight: (context) => {
				if (!originAllowed(context, config)) {
					return context.json({ error: "Origin is not allowed" }, 403);
				}

				return jsonRequest(context) ? null : context.json({ error: "Content-Type must be application/json" }, 415);
			},
			ownerId: (account) => account.id,
			email: (account) => account.email,
			resolve: async (accountId) => {
				if (!(await services.accounts.isEnabled(accountId)) || (await services.sharedMailboxes?.isShared(accountId))) {
					return null;
				}

				return await services.accounts.findById(accountId);
			},
			verifyIdentity: async (context, account, password, code) => {
				if (typeof password !== "string" || !(await services.accounts.verifyPassword(account.id, password))) {
					return context.json({ error: "Password is incorrect" }, 403);
				}

				if (services.accountTwoFactor && (await services.accountTwoFactor.enabled(account.id))) {
					if (typeof code !== "string" || !code.trim()) {
						return context.json({ error: "Enter the code from your authenticator app", twoFactorRequired: true }, 401);
					}

					const check = await services.accountTwoFactor.verify(account.id, code);
					return check === "accepted" ? null : twoFactorFailure(context, check);
				}

				return null;
			},
			twoFactor: async (context, account, code) => {
				if (!services.accountTwoFactor || !(await services.accountTwoFactor.enabled(account.id))) {
					return null;
				}

				if (typeof code !== "string" || !code.trim()) {
					return context.json({ error: "Enter the code from your authenticator app", twoFactorRequired: true }, 401);
				}

				const check = await services.accountTwoFactor.verify(account.id, code);

				if (check !== "accepted") {
					await services.securityLog?.webTwoFactorFailure(account, { userAgent: context.req.headers.get("user-agent"), address: getClientIp(context) });
					return twoFactorFailure(context, check);
				}

				return null;
			},
			completeSignIn: (context, account, _provider, after) => completeSignIn(context, account, after),
			sessionHash: sessionTokenHash,
			linked: async (context, account, provider) =>
				services.securityLog?.ssoLinked(account, provider, { userAgent: context.req.headers.get("user-agent"), address: getClientIp(context) }),
		});
	}

	if (services.accountTwoFactor) {
		const twoFactor = services.accountTwoFactor;

		app.get("/api/v1/auth/two-factor", async (context) => {
			const account = await currentAccount(context, services);

			if (!account) {
				return context.json({ error: "Authentication required" }, 401);
			}

			return context.json(await twoFactor.status(account.id), 200, { "Cache-Control": "no-store" });
		});

		app.post("/api/v1/auth/two-factor/setup", async (context) => {
			const signedIn = await signedInMutation(context);

			if (signedIn.response) {
				return signedIn.response;
			}

			const failure = await confirmIdentity(context, signedIn.account.id, ["password"]);

			if (failure) {
				return failure;
			}

			try {
				return context.json(await twoFactor.begin(signedIn.account.id, signedIn.account.email), 200, { "Cache-Control": "no-store" });
			} catch (error) {
				if (error instanceof TwoFactorAlreadyEnabledError) {
					return context.json({ error: error.message }, 409);
				}

				throw error;
			}
		});

		app.post("/api/v1/auth/two-factor/confirm", async (context) => {
			const signedIn = await signedInMutation(context);

			if (signedIn.response) {
				return signedIn.response;
			}

			const body = exactRecord(await requestBody(context), ["code"]);

			if (!body || typeof body.code !== "string") {
				return context.json({ error: "Request body is invalid" }, 400);
			}

			try {
				const recoveryCodes = await twoFactor.confirm(signedIn.account.id, body.code);

				if (!recoveryCodes) {
					return context.json({ error: "The code is incorrect" }, 400);
				}

				await services.sessions.deleteForAccount(signedIn.account.id);
				const session = await services.sessions.create(signedIn.account.id);
				return context.json({ recoveryCodes, ...issuedSession(context, session) }, 200, {
					"Cache-Control": "no-store",
					"Set-Cookie": sessionCookie(session.token, config, context.req),
				});
			} catch (error) {
				if (error instanceof TwoFactorNotPendingError) {
					return context.json({ error: error.message }, 409);
				}

				throw error;
			}
		});

		app.post("/api/v1/auth/two-factor/recovery-codes", async (context) => {
			const signedIn = await signedInMutation(context);

			if (signedIn.response) {
				return signedIn.response;
			}

			if (!(await twoFactor.enabled(signedIn.account.id))) {
				return context.json({ error: "Two-factor sign-in is turned off" }, 409);
			}

			const failure = await confirmIdentity(context, signedIn.account.id, ["password", "code"]);

			if (failure) {
				return failure;
			}

			return context.json({ recoveryCodes: await twoFactor.regenerateRecoveryCodes(signedIn.account.id) }, 200, { "Cache-Control": "no-store" });
		});

		app.post("/api/v1/auth/two-factor/disable", async (context) => {
			const signedIn = await signedInMutation(context);

			if (signedIn.response) {
				return signedIn.response;
			}

			if (!(await twoFactor.enabled(signedIn.account.id))) {
				return context.json({ error: "Two-factor sign-in is turned off" }, 409);
			}

			const failure = await confirmIdentity(context, signedIn.account.id, ["password", "code"]);

			if (failure) {
				return failure;
			}

			await twoFactor.disable(signedIn.account.id);
			return context.json(await twoFactor.status(signedIn.account.id), 200, { "Cache-Control": "no-store" });
		});
	}

	app.post("/api/v1/auth/register", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const checked = withoutTurnstileToken(await requestBody(context));
		const submitted = checked.value;
		let vaultKey: unknown;
		let value = submitted;

		if (typeof submitted === "object" && submitted !== null && !Array.isArray(submitted) && Object.hasOwn(submitted, "vaultKey")) {
			const { vaultKey: provided, ...rest } = submitted as Record<string, unknown>;
			vaultKey = provided;
			value = rest;

			if (!services.vaultKeys) {
				return context.json({ error: "Standard mailboxes are unavailable" }, 503);
			}
		}

		const body =
			exactRecord(value, ["email", "authenticationPassword", "vaultRegistration"]) ??
			exactRecord(value, ["email", "authenticationPassword", "vaultRegistration", "invitationCode"]) ??
			exactRecord(value, ["email", "authenticationPassword", "vaultRegistration", "managerInvitationCode"]);

		if (!body || typeof body.email !== "string" || typeof body.authenticationPassword !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const rejected = await turnstileRejection(context, services.turnstile, checked.token, "register");

		if (rejected) {
			return rejected;
		}

		const invitationCode = typeof body.invitationCode === "string" ? body.invitationCode.trim() : "";
		const domainInvitation = invitationCode.startsWith("rmm_");
		const domainSetup = invitationCode.startsWith("rms_");
		const invitation =
			invitationCode && !domainInvitation && !domainSetup && services.invitations ? await services.invitations.validFor(invitationCode, body.email) : null;
		const managerInvitationCode = typeof body.managerInvitationCode === "string" ? body.managerInvitationCode.trim() : "";

		if ((managerInvitationCode || domainInvitation) && !services.domainAccess) {
			return context.json({ error: "Domain onboarding is unavailable" }, 503);
		}

		if (domainSetup && !services.domainSetups) {
			return context.json({ error: "Domain setup is unavailable" }, 503);
		}

		const registrationRequiresInvite = services.serverSettings
			? (
					await services.serverSettings.get({
						defaultStorageLimitBytes: config.defaultStorageLimitBytes ?? 1024 * 1024 * 1024,
						freeMonthlySendLimit: config.freeMonthlySendLimit ?? 100,
						registrationRequiresInvite: config.registrationRequiresInvite ?? false,
					})
				).registrationRequiresInvite
			: config.registrationRequiresInvite;

		if ((registrationRequiresInvite || invitationCode) && !invitation && !managerInvitationCode && !domainInvitation && !domainSetup) {
			return context.json({ error: "Invitation is invalid or has expired" }, 403);
		}

		if (await services.accounts.addressInUse(body.email)) {
			return context.json({ error: "Account already exists" }, 409);
		}

		try {
			if (vaultKey !== undefined) {
				await services.vaultKeys?.verify(body.vaultRegistration, vaultKey);
			}

			const account =
				managerInvitationCode && services.domainAccess
					? (
							await services.domainAccess.registerManager(managerInvitationCode, {
								email: body.email,
								authenticationPassword: body.authenticationPassword,
								vaultRegistration: body.vaultRegistration,
							})
						).account
					: domainInvitation && services.domainAccess
						? await services.domainAccess.registerInvitedMailbox(invitationCode, {
								email: body.email,
								authenticationPassword: body.authenticationPassword,
								vaultRegistration: body.vaultRegistration,
							})
						: domainSetup && services.domainSetups
							? (
									await services.domainSetups.register(invitationCode, {
										email: body.email,
										authenticationPassword: body.authenticationPassword,
										vaultRegistration: body.vaultRegistration,
									})
								).account
							: invitation && services.mailboxes
								? await services.mailboxes.create({
										email: body.email,
										authenticationPassword: body.authenticationPassword,
										vaultRegistration: body.vaultRegistration,
										limits: invitation.limits,
										requireHostedDomain: false,
									})
								: await services.accounts.create({
										email: body.email,
										authenticationPassword: body.authenticationPassword,
										vaultRegistration: body.vaultRegistration,
									});

			if (invitation && services.invitations) {
				await services.invitations.markUsed(invitation.id, account.id);
			}

			if (typeof vaultKey === "string") {
				await services.vaultKeys?.store(account.id, account.vaultRegistration, vaultKey);
			}

			const session = await services.sessions.create(account.id);
			const device = await signedInDevice(context, services, account);

			return context.json({ account: await publicAccount(account, services), ...issuedSession(context, session), ...(device && { device }) }, 201, {
				"Cache-Control": "no-store",
				"Set-Cookie": sessionCookie(session.token, config, context.req),
			});
		} catch (error) {
			if (error instanceof DomainAccountLimitError || error instanceof DomainAccountExistsError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof InvalidDomainLicenseError) {
				return context.json({ error: error.message }, 403);
			}

			if (error instanceof InvalidDomainInvitationError) {
				return context.json({ error: error.message }, 403);
			}

			if (error instanceof InvalidDomainSetupInvitationError) {
				return context.json({ error: error.message }, 403);
			}

			if (error instanceof DomainAlreadyExistsError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.post("/api/v1/auth/login", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const submitted = withoutTurnstileToken(await requestBody(context));
		const parsed = credentials(submitted.value);

		if (!parsed) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const rejected = await turnstileRejection(context, services.turnstile, submitted.token, "login");

		if (rejected) {
			return rejected;
		}

		const authenticated = await services.accounts.authenticate(parsed.email, parsed.authenticationPassword);
		const account = authenticated && !(await services.sharedMailboxes?.isShared(authenticated.id)) ? authenticated : null;

		if (!account) {
			services.securityLog?.failure(parsed.email, "web", getClientIp(context));
			return context.json({ error: "Email or password is incorrect" }, 401);
		}

		if (services.accountTwoFactor && (await services.accountTwoFactor.enabled(account.id))) {
			if (!parsed.code?.trim()) {
				services.securityLog?.webPasswordAccepted(account, { userAgent: context.req.headers.get("user-agent"), address: getClientIp(context) });
				return context.json({ error: "Enter the code from your authenticator app", twoFactorRequired: true }, 401);
			}

			const check = await services.accountTwoFactor.verify(account.id, parsed.code);

			if (check !== "accepted") {
				await services.securityLog?.webTwoFactorFailure(account, { userAgent: context.req.headers.get("user-agent"), address: getClientIp(context) });
				return twoFactorFailure(context, check);
			}
		}

		return await completeSignIn(context, account);
	});

	app.post("/api/v1/auth/logout", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const token = sessionToken(context.req);

		if (token) {
			await services.sessions.delete(token);
		}

		return context.json({ success: true }, 200, {
			"Cache-Control": "no-store",
			"Set-Cookie": expiredCookie(config, context.req),
		});
	});

	app.get("/api/v1/auth/sign-ins", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		if (!services.securityLog) {
			return context.json({ error: "Sign-in history is unavailable" }, 503);
		}

		return context.json({ signIns: await services.securityLog.signIns(account.id, context.req.headers.get(DEVICE_HEADER)) }, 200, {
			"Cache-Control": "no-store",
		});
	});

	app.get("/api/v1/auth/me", async (context) => {
		const access = await currentAccess(context, services);

		if (!access) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const member = access.delegate ? await services.accounts.findById(access.delegate.memberId) : null;
		return context.json(
			{
				account: {
					...(await publicAccount(access.account, services)),
					...(access.delegate && member && { shared: { role: access.delegate.role, memberEmail: member.email, memberId: member.id } }),
				},
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.put("/api/v1/auth/profile", async (context) => {
		if (!originAllowed(context, config)) return context.json({ error: "Origin is not allowed" }, 403);
		if (!jsonRequest(context)) return context.json({ error: "Content-Type must be application/json" }, 415);
		const account = await currentAccount(context, services);
		if (!account) return context.json({ error: "Authentication required" }, 401);
		const body = exactRecord(await requestBody(context), ["displayName"]);
		if (!body || typeof body.displayName !== "string") return context.json({ error: "Request body is invalid" }, 400);

		try {
			const updated = await services.accounts.setDisplayName(account.id, body.displayName);
			return context.json({ account: updated ? await publicAccount(updated, services) : null }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			return context.json({ error: error instanceof Error ? error.message : "Display name is invalid" }, 400);
		}
	});

	app.put("/api/v1/auth/vault-registration", async (context) => {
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

		const body = exactRecord(await requestBody(context), ["vaultRegistration"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const updated = await services.accounts.updateVaultRegistration(account.id, body.vaultRegistration);

			return context.json({ account: updated ? await publicAccount(updated, services) : null }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.put("/api/v1/auth/password", async (context) => {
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

		const body = exactRecord(await requestBody(context), ["currentPassword", "newPassword"]);

		if (!body || typeof body.currentPassword !== "string" || typeof body.newPassword !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (!(await services.accounts.verifyPassword(account.id, body.currentPassword))) {
			return context.json({ error: "Current password is incorrect" }, 403);
		}

		try {
			await services.accounts.setPassword(account.id, body.newPassword);
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		await services.sessions.deleteForAccount(account.id);
		const session = await services.sessions.create(account.id);
		return context.json({ success: true, ...issuedSession(context, session) }, 200, {
			"Cache-Control": "no-store",
			"Set-Cookie": sessionCookie(session.token, config, context.req),
		});
	});

	app.delete("/api/v1/auth/account", async (context) => {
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

		if (!services.accountRemoval) {
			return context.json({ error: "Account deletion is unavailable" }, 503);
		}

		const failure = await confirmIdentity(context, account.id, (await twoFactorEnabled(account.id)) ? ["password", "code"] : ["password"]);

		if (failure) {
			return failure;
		}

		await services.accountRemoval.remove(account.id);
		return context.json({ success: true }, 200, {
			"Cache-Control": "no-store",
			"Set-Cookie": expiredCookie(config, context.req),
		});
	});

	app.get("/api/v1/auth/vault-key", async (context) => {
		const account = await currentAccount(context, services);

		if (!account) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const vaultKey = await services.vaultKeys?.get(account.id);

		if (!vaultKey) {
			return context.json({ error: "This mailbox is zero-access" }, 404, {
				"Cache-Control": "no-store",
			});
		}

		return context.json({ vaultKey }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/auth/vault-key", async (context) => {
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

		if (!services.vaultKeys) {
			return context.json({ error: "Standard mailboxes are unavailable" }, 503);
		}

		const body = exactRecord(await requestBody(context), ["vaultKey"]);

		if (!body || typeof body.vaultKey !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			await services.vaultKeys.store(account.id, account.vaultRegistration, body.vaultKey);
		} catch (error) {
			if (error instanceof InvalidVaultKeyError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		return context.json({ account: await publicAccount(account, services) }, 200, { "Cache-Control": "no-store" });
	});

	app.delete("/api/v1/auth/vault-key", async (context) => {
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

		if (!services.vaultKeys || (await services.vaultKeys.mode(account.id)) !== "standard") {
			return context.json({ error: "This mailbox is already zero-access" }, 409);
		}

		const body = exactRecord(await requestBody(context), ["vaultRegistration"]);

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const updated = await services.accounts.updateVaultRegistration(account.id, body.vaultRegistration);

			if (!updated) {
				return context.json({ error: "Authentication required" }, 401);
			}

			await services.vaultKeys.remove(account.id);
			return context.json({ account: await publicAccount(updated, services) }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});
}
