import type { Context, Web } from "@rabbit-company/web";
import {
	MAX_SSO_PROVIDERS,
	SSO_AUDIENCES,
	SsoIdentityTakenError,
	SsoProviderLimitError,
	ssoProviderAllowsEmail,
	ssoProviderInput,
	ssoProviderServes,
	type SsoKind,
	type SsoProvider,
} from "../database/sso-repository.ts";
import { SSO_CALLBACK_PATH, SSO_LOGOUT_PATH, SsoError, type SingleSignOn } from "../services/single-sign-on.ts";
import type { AdminAuthorization } from "./admin.ts";
import { exactRecord, requestBody } from "./auth.ts";

const NO_STORE = { "Cache-Control": "no-store" };
const LOGIN_COOKIE = "rabbitmail_sso";
const LOGIN_MAX_AGE = 10 * 60;

type Gate<T> = (context: Context) => Promise<{ owner: T; response?: never } | { owner?: never; response: Response }>;

export interface SsoCookieConfig {
	sessionCookieSecure: boolean;
	sessionCookieSameSite: "Lax" | "None" | "Strict";
}

export interface SsoOwnerHooks {
	linked(context: Context, ownerId: string, provider: SsoProvider, subject: string, label: string): Promise<void>;
}

export interface SsoOwnerRouteServices<T> {
	prefix: "/api/v1/auth/sso" | "/api/v1/admin/sso";
	kind: SsoKind;
	sso: SingleSignOn;
	cookie: SsoCookieConfig;
	signedIn: Gate<T>;
	signedInMutation(context: Context, json: boolean): ReturnType<Gate<T>>;
	preflight(context: Context): Response | null;
	ownerId(owner: T): string;
	email(owner: T): string;
	resolve(ownerId: string): Promise<T | null>;
	verifyIdentity(context: Context, owner: T, password: unknown, code: unknown): Promise<Response | null>;
	twoFactor(context: Context, owner: T, code: unknown): Promise<Response | null>;
	completeSignIn(context: Context, owner: T, providerName: string, after: (session: { token: string; expiresAt: string }) => Promise<void>): Promise<Response>;
	sessionHash(token: string): Promise<string>;
	linked?(context: Context, owner: T, providerName: string): Promise<void> | void;
}

const ownerHooks = new WeakMap<SingleSignOn, Map<SsoKind, SsoOwnerHooks>>();

function loginCookie(value: string, config: SsoCookieConfig, maxAge: number): string {
	const sameSite = config.sessionCookieSameSite === "None" ? "None" : "Lax";
	const attributes = [`${LOGIN_COOKIE}=${value}`, `Path=${SSO_CALLBACK_PATH}`, "HttpOnly", `SameSite=${sameSite}`, `Max-Age=${maxAge}`];

	if (config.sessionCookieSecure || sameSite === "None") {
		attributes.push("Secure");
	}

	return attributes.join("; ");
}

function loginCookieValue(request: Request): string | null {
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const [name, ...value] = part.trim().split("=");

		if (name === LOGIN_COOKIE) {
			return value.join("=") || null;
		}
	}

	return null;
}

function returnTarget(context: Context, value: unknown): string | null {
	const origin = context.req.headers.get("origin");

	if (typeof value !== "string" || value.length > 2048 || !origin) {
		return null;
	}

	try {
		const url = new URL(value);

		if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== origin || url.username || url.password) {
			return null;
		}

		url.hash = "";
		return url.href;
	} catch {
		return null;
	}
}

function failure(context: Context, error: unknown): Response {
	if (error instanceof SsoError) {
		return context.json({ error: error.message }, error.status as 400, NO_STORE);
	}

	throw error;
}

function expiredPage(): Response {
	return new Response(
		'<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Sign-in expired</title><meta name="viewport" content="width=device-width"></head><body><p>This sign-in has expired or was started in another browser. Go back to RabbitMail and start it again.</p></body></html>',
		{
			status: 400,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy": "default-src 'none'",
				"Referrer-Policy": "no-referrer",
			},
		},
	);
}

export function registerSsoPublicRoutes(app: Web, sso: SingleSignOn, cookie: SsoCookieConfig): void {
	ownerHooks.set(sso, ownerHooks.get(sso) ?? new Map());

	app.get("/api/v1/sso/providers", async (context) => {
		const audience = new URL(context.req.url).searchParams.get("for");
		const kind: SsoKind | null = audience === "mailboxes" ? "account" : audience === "administrators" ? "administrator" : null;

		if (!kind) {
			return context.json({ error: "Choose mailboxes or administrators" }, 400);
		}

		return context.json({ providers: await sso.providers(kind) }, 200, NO_STORE);
	});

	app.get(SSO_CALLBACK_PATH, async (context) => {
		const clear = loginCookie("", cookie, 0);
		const hooks = ownerHooks.get(sso);
		const finished = await sso.finish(loginCookieValue(context.req), context.req.url, {
			resolveLinked: (kind, providerId, subject) => sso.repository.findOwner(kind, providerId, subject),
			linked: async (login, provider, label) => {
				const hook = hooks?.get(login.kind);

				if (!hook || !login.ownerId || !login.subject) {
					throw new SsoError("Linking is not available");
				}

				await hook.linked(context, login.ownerId, provider, login.subject, label);
			},
		});

		if (!finished) {
			const page = expiredPage();
			page.headers.set("Set-Cookie", clear);
			return page;
		}

		return new Response(null, {
			status: 303,
			headers: {
				Location: `${finished.returnTo}#${finished.fragment}`,
				"Set-Cookie": clear,
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
			},
		});
	});

	app.post(`${SSO_LOGOUT_PATH}/:id`, async (context) => {
		const type = context.req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
		const declared = Number(context.req.headers.get("content-length") ?? Number.NaN);

		if (type !== "application/x-www-form-urlencoded" || (Number.isFinite(declared) && declared > 65536)) {
			return context.json({ error: "Logout request is invalid" }, 400, NO_STORE);
		}

		try {
			const text = await context.req.text();

			if (text.length > 65536) {
				return context.json({ error: "Logout request is invalid" }, 400, NO_STORE);
			}

			const params = new URLSearchParams(text);

			if (params.getAll("logout_token").length !== 1) {
				return context.json({ error: "Logout request is invalid" }, 400, NO_STORE);
			}

			await sso.logout(context.params.id ?? "", params.get("logout_token"));
			return new Response(null, { status: 200, headers: NO_STORE });
		} catch (error) {
			return failure(context, error);
		}
	});
}

export function registerSsoOwnerRoutes<T>(app: Web, services: SsoOwnerRouteServices<T>): void {
	const { prefix, kind, sso } = services;
	const allowed = (provider: SsoProvider, owner: T) => kind === "administrator" || ssoProviderAllowsEmail(provider, services.email(owner));
	const hooks = ownerHooks.get(sso) ?? new Map<SsoKind, SsoOwnerHooks>();
	ownerHooks.set(sso, hooks);

	hooks.set(kind, {
		linked: async (context, ownerId, provider, subject, label) => {
			const owner = await services.resolve(ownerId);

			if (!owner || !allowed(provider, owner)) {
				throw new SsoError("This sign-in provider is not available for this account");
			}

			try {
				await sso.repository.link(kind, ownerId, provider.id, subject, label);
			} catch (error) {
				if (error instanceof SsoIdentityTakenError) {
					throw new SsoError(error.message, 409);
				}

				throw error;
			}

			await services.linked?.(context, owner, provider.name);
		},
	});

	app.post(`${prefix}/start`, async (context) => {
		const rejected = services.preflight(context);

		if (rejected) {
			return rejected;
		}

		const body = exactRecord(await requestBody(context), ["provider", "challenge", "returnTo"]);
		const returnTo = returnTarget(context, body?.returnTo);

		if (!body || !returnTo || typeof body.challenge !== "string") {
			return context.json({ error: "Request body is invalid" }, 400, NO_STORE);
		}

		try {
			const provider = await sso.usableProvider(body.provider, kind);
			const started = await sso.start({ provider, kind, purpose: "sign-in", ownerId: null, challenge: body.challenge, returnTo });
			return context.json({ url: started.url }, 200, { ...NO_STORE, "Set-Cookie": loginCookie(started.loginToken, services.cookie, LOGIN_MAX_AGE) });
		} catch (error) {
			return failure(context, error);
		}
	});

	app.post(`${prefix}/complete`, async (context) => {
		const rejected = services.preflight(context);

		if (rejected) {
			return rejected;
		}

		const value = await requestBody(context);
		const body = exactRecord(value, ["handoff", "verifier"]) ?? exactRecord(value, ["handoff", "verifier", "code"]);

		if (!body || (body.code !== undefined && typeof body.code !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400, NO_STORE);
		}

		try {
			const handoff = await sso.handoff(kind, body.handoff, body.verifier);
			const owner = await services.resolve(handoff.ownerId);
			const provider = await sso.usableProvider(handoff.providerId, kind);

			if (!owner || !allowed(provider, owner)) {
				await sso.repository.consumeHandoff(handoff.handoffHash);
				return context.json({ error: "This account cannot sign in with this provider" }, 403, NO_STORE);
			}

			const challenge = await services.twoFactor(context, owner, body.code);

			if (challenge) {
				return challenge;
			}

			if (!(await sso.repository.consumeHandoff(handoff.handoffHash))) {
				return context.json({ error: "This sign-in has expired. Start it again" }, 401, NO_STORE);
			}

			return await services.completeSignIn(context, owner, handoff.providerName, async (session) => {
				await sso.repository.recordSession(
					await services.sessionHash(session.token),
					kind,
					handoff.providerId,
					handoff.subject,
					handoff.providerSession,
					session.expiresAt,
				);
			});
		} catch (error) {
			return failure(context, error);
		}
	});

	app.get(`${prefix}/identities`, async (context) => {
		const signedIn = await services.signedIn(context);

		if (signedIn.response) {
			return signedIn.response;
		}

		const providers = (await sso.repository.listProviders()).filter((provider) => ssoProviderServes(provider, kind) && allowed(provider, signedIn.owner));
		return context.json(
			{
				identities: await sso.repository.identities(kind, services.ownerId(signedIn.owner)),
				providers: providers.map(({ id, name }) => ({ id, name })),
			},
			200,
			NO_STORE,
		);
	});

	app.post(`${prefix}/link`, async (context) => {
		const signedIn = await services.signedInMutation(context, true);

		if (signedIn.response) {
			return signedIn.response;
		}

		const value = await requestBody(context);
		const body = exactRecord(value, ["provider", "returnTo", "password"]) ?? exactRecord(value, ["provider", "returnTo", "password", "code"]);
		const returnTo = returnTarget(context, body?.returnTo);

		if (!body || !returnTo || typeof body.password !== "string" || (body.code !== undefined && typeof body.code !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400, NO_STORE);
		}

		const owner = signedIn.owner;
		const denied = await services.verifyIdentity(context, owner, body.password, body.code);

		if (denied) {
			return denied;
		}

		try {
			const provider = await sso.usableProvider(body.provider, kind);

			if (!allowed(provider, owner)) {
				return context.json({ error: "This sign-in provider is not available for this account" }, 403, NO_STORE);
			}

			const started = await sso.start({ provider, kind, purpose: "link", ownerId: services.ownerId(owner), challenge: "", returnTo });
			return context.json({ url: started.url }, 200, { ...NO_STORE, "Set-Cookie": loginCookie(started.loginToken, services.cookie, LOGIN_MAX_AGE) });
		} catch (error) {
			return failure(context, error);
		}
	});

	app.delete(`${prefix}/identities/:id`, async (context) => {
		const signedIn = await services.signedInMutation(context, false);

		if (signedIn.response) {
			return signedIn.response;
		}

		const removed = await sso.repository.unlink(kind, services.ownerId(signedIn.owner), context.params.id ?? "");
		return removed
			? context.json({ identities: await sso.repository.identities(kind, services.ownerId(signedIn.owner)) }, 200, NO_STORE)
			: context.json({ error: "Linked sign-in not found" }, 404, NO_STORE);
	});
}

export interface SsoAdminRouteServices {
	authorize(context: Context): Promise<AdminAuthorization>;
	authorizeMutation(context: Context, json: boolean): Promise<AdminAuthorization>;
	sso: SingleSignOn;
}

const PROVIDER_FIELDS = ["name", "issuer", "clientId", "audience", "domains", "enabled"];

export function registerSsoAdminRoutes(app: Web, services: SsoAdminRouteServices): void {
	const { sso } = services;
	const view = (provider: SsoProvider) => ({ ...provider, logoutUri: `${sso.logoutBase}/${provider.id}` });
	const input = (value: unknown) => exactRecord(value, PROVIDER_FIELDS) ?? exactRecord(value, [...PROVIDER_FIELDS, "clientSecret"]);

	app.get("/api/v1/admin/sso/providers", async (context) => {
		const authorization = await services.authorize(context);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(
			{
				providers: (await sso.repository.listProviders()).map(view),
				redirectUri: sso.redirectUri,
				audiences: SSO_AUDIENCES,
				maxProviders: MAX_SSO_PROVIDERS,
			},
			200,
			NO_STORE,
		);
	});

	app.post("/api/v1/admin/sso/providers", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = input(await requestBody(context));

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400, NO_STORE);
		}

		try {
			const parsed = ssoProviderInput(body);
			await sso.check(parsed);
			const provider = await sso.repository.createProvider(parsed);
			return context.json({ provider: view(provider) }, 201, NO_STORE);
		} catch (error) {
			if (error instanceof SsoProviderLimitError) {
				return context.json({ error: error.message }, 409, NO_STORE);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400, NO_STORE);
			}

			return failure(context, error);
		}
	});

	app.put("/api/v1/admin/sso/providers/:id", async (context) => {
		const authorization = await services.authorizeMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const id = context.params.id ?? "";
		const body = input(await requestBody(context));

		if (!body) {
			return context.json({ error: "Request body is invalid" }, 400, NO_STORE);
		}

		try {
			const parsed = ssoProviderInput(body);

			if (!(await sso.repository.provider(id))) {
				return context.json({ error: "Sign-in provider not found" }, 404, NO_STORE);
			}

			await sso.check(parsed, id);
			const provider = await sso.repository.updateProvider(id, parsed);
			sso.forget(id);

			if (!provider) {
				return context.json({ error: "Sign-in provider not found" }, 404, NO_STORE);
			}

			return context.json({ provider: view(provider) }, 200, NO_STORE);
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400, NO_STORE);
			}

			return failure(context, error);
		}
	});

	app.delete("/api/v1/admin/sso/providers/:id", async (context) => {
		const authorization = await services.authorizeMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		const id = context.params.id ?? "";

		if (!(await sso.repository.deleteProvider(id))) {
			return context.json({ error: "Sign-in provider not found" }, 404, NO_STORE);
		}

		sso.forget(id);
		return context.json({ success: true }, 200, NO_STORE);
	});
}
