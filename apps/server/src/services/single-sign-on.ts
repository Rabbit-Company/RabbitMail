import { OidcClient, OidcError, type PendingLogin } from "@rabbit-company/oidc";
import {
	ssoProviderServes,
	type SsoKind,
	type SsoLogin,
	type SsoProvider,
	type SsoProviderInput,
	type SsoPurpose,
	type SsoRepository,
} from "../database/sso-repository.ts";

const LOGIN_TTL_MS = 10 * 60 * 1000;
const HANDOFF_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export const SSO_CALLBACK_PATH = "/api/v1/sso/callback";
export const SSO_LOGOUT_PATH = "/api/v1/sso/logout";

export class SsoError extends Error {
	readonly status: number;

	constructor(message: string, status = 400) {
		super(message);
		this.name = "SsoError";
		this.status = status;
	}
}

export interface SingleSignOnOptions {
	publicUrl: string;
	fetch?: typeof fetch;
}

export interface StartedSso {
	url: string;
	loginToken: string;
}

export interface FinishedSso {
	returnTo: string;
	fragment: string;
}

export interface SsoHandoff {
	providerId: string;
	providerName: string;
	ownerId: string;
	subject: string;
	providerSession: string | null;
}

function randomSecret(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

async function sha256(value: string, encoding: "hex" | "base64url"): Promise<string> {
	return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString(encoding);
}

function sameText(left: string, right: string): boolean {
	const a = new TextEncoder().encode(left);
	const b = new TextEncoder().encode(right);
	let difference = a.length ^ b.length;

	for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
		difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
	}

	return difference === 0;
}

function identityLabel(identity: { email?: string | null; preferredUsername?: string | null; name?: string | null; subject: string }): string {
	return identity.email || identity.preferredUsername || identity.name || identity.subject;
}

function failureMessage(error: unknown): string {
	if (error instanceof SsoError) {
		return error.message;
	}

	if (error instanceof OidcError) {
		if (error.code === "provider_error") {
			return error.providerError === "access_denied" ? "The sign-in was cancelled at the provider" : "The provider refused the sign-in";
		}

		return error.code === "login_expired" ? "The sign-in took too long. Start it again" : `The sign-in could not be checked. ${error.message}`;
	}

	return "The sign-in could not be completed";
}

export class SingleSignOn {
	readonly repository: SsoRepository;
	readonly redirectUri: string;
	readonly logoutBase: string;
	readonly #fetch: typeof fetch | undefined;
	readonly #clients = new Map<string, { updatedAt: string; client: OidcClient }>();

	constructor(repository: SsoRepository, options: SingleSignOnOptions) {
		this.repository = repository;
		this.redirectUri = `${options.publicUrl}${SSO_CALLBACK_PATH}`;
		this.logoutBase = `${options.publicUrl}${SSO_LOGOUT_PATH}`;
		this.#fetch = options.fetch;
	}

	#build(issuer: string, clientId: string, clientSecret: string | null): OidcClient {
		return new OidcClient({
			issuer,
			clientId,
			...(clientSecret ? { clientSecret } : {}),
			redirectUri: this.redirectUri,
			...(this.#fetch ? { fetch: this.#fetch } : {}),
		});
	}

	async #client(provider: SsoProvider): Promise<OidcClient> {
		const cached = this.#clients.get(provider.id);

		if (cached && cached.updatedAt === provider.updatedAt) {
			return cached.client;
		}

		const client = this.#build(provider.issuer, provider.clientId, await this.repository.clientSecret(provider.id));
		this.#clients.set(provider.id, { updatedAt: provider.updatedAt, client });
		return client;
	}

	forget(providerId: string): void {
		this.#clients.delete(providerId);
	}

	async check(input: SsoProviderInput, existingId?: string): Promise<void> {
		const secret = input.clientSecret === undefined && existingId ? await this.repository.clientSecret(existingId) : (input.clientSecret ?? null);

		try {
			await this.#build(input.issuer, input.clientId, secret).metadata();
		} catch (error) {
			throw new SsoError(error instanceof OidcError ? `The provider could not be used. ${error.message}` : "The provider could not be reached", 400);
		}
	}

	async providers(kind: SsoKind): Promise<Array<{ id: string; name: string }>> {
		return (await this.repository.listProviders()).filter((provider) => ssoProviderServes(provider, kind)).map(({ id, name }) => ({ id, name }));
	}

	async usableProvider(id: unknown, kind: SsoKind): Promise<SsoProvider> {
		const provider = typeof id === "string" && id.length <= 64 ? await this.repository.provider(id) : null;

		if (!provider || !ssoProviderServes(provider, kind)) {
			throw new SsoError("This sign-in provider is not available", 404);
		}

		return provider;
	}

	async start(input: {
		provider: SsoProvider;
		kind: SsoKind;
		purpose: SsoPurpose;
		ownerId: string | null;
		challenge: string;
		returnTo: string;
	}): Promise<StartedSso> {
		if (input.purpose === "sign-in" && !CHALLENGE_PATTERN.test(input.challenge)) {
			throw new SsoError("Request body is invalid", 400);
		}

		const client = await this.#client(input.provider);
		let started: { url: URL | string; pending: PendingLogin };

		try {
			started = await client.startLogin();
		} catch (error) {
			throw new SsoError(failureMessage(error), 502);
		}

		const loginToken = randomSecret();
		await this.repository.startLogin({
			idHash: await sha256(loginToken, "hex"),
			providerId: input.provider.id,
			kind: input.kind,
			purpose: input.purpose,
			ownerId: input.ownerId,
			pending: JSON.stringify(started.pending),
			challenge: input.challenge,
			returnTo: input.returnTo,
			expiresAt: new Date(Date.now() + LOGIN_TTL_MS).toISOString(),
		});
		return { url: String(started.url), loginToken };
	}

	async finish(
		loginToken: string | null,
		callbackUrl: string,
		owners: {
			resolveLinked(kind: SsoKind, providerId: string, subject: string): Promise<string | null>;
			linked(login: SsoLogin, provider: SsoProvider, label: string): Promise<void>;
		},
	): Promise<FinishedSso | null> {
		if (!loginToken || !SECRET_PATTERN.test(loginToken)) {
			return null;
		}

		const idHash = await sha256(loginToken, "hex");
		const login = await this.repository.pendingLogin(idHash);

		if (!login?.pending) {
			return null;
		}

		const fail = async (error: unknown): Promise<FinishedSso> => {
			await this.repository.deleteLogin(idHash);
			return { returnTo: login.returnTo, fragment: `sso-error=${encodeURIComponent(failureMessage(error))}` };
		};

		try {
			const provider = await this.usableProvider(login.providerId, login.kind);
			const client = await this.#client(provider);
			const { identity } = await client.finishLogin(JSON.parse(login.pending) as PendingLogin, callbackUrl);

			if (login.purpose === "link") {
				await this.repository.deleteLogin(idHash);
				await owners.linked({ ...login, subject: identity.subject }, provider, identityLabel(identity));
				return { returnTo: login.returnTo, fragment: `sso-linked=${encodeURIComponent(provider.name)}` };
			}

			const ownerId = await owners.resolveLinked(login.kind, provider.id, identity.subject);

			if (!ownerId) {
				throw new SsoError(
					login.kind === "account"
						? `No mailbox is linked to this ${provider.name} sign-in. Sign in with your password once and link it in Settings`
						: `No administrator is linked to this ${provider.name} sign-in. Sign in with your password once and link it in Settings`,
				);
			}

			const handoff = randomSecret();
			await this.repository.toHandoff(
				idHash,
				await sha256(handoff, "hex"),
				ownerId,
				identity.subject,
				identity.sessionId ?? null,
				new Date(Date.now() + HANDOFF_TTL_MS).toISOString(),
			);
			return { returnTo: login.returnTo, fragment: `sso=${handoff}` };
		} catch (error) {
			return fail(error);
		}
	}

	async handoff(kind: SsoKind, code: unknown, verifier: unknown): Promise<SsoHandoff & { handoffHash: string }> {
		if (typeof code !== "string" || !SECRET_PATTERN.test(code) || typeof verifier !== "string" || !SECRET_PATTERN.test(verifier)) {
			throw new SsoError("This sign-in has expired. Start it again", 401);
		}

		const handoffHash = await sha256(code, "hex");
		const login = await this.repository.handoff(handoffHash);

		if (!login || login.kind !== kind || login.purpose !== "sign-in" || !login.ownerId || !login.subject) {
			throw new SsoError("This sign-in has expired. Start it again", 401);
		}

		if (!sameText(await sha256(verifier, "base64url"), login.challenge)) {
			await this.repository.consumeHandoff(handoffHash);
			throw new SsoError("This sign-in was started in another browser. Start it again", 401);
		}

		const provider = await this.usableProvider(login.providerId, kind);
		return {
			handoffHash,
			providerId: provider.id,
			providerName: provider.name,
			ownerId: login.ownerId,
			subject: login.subject,
			providerSession: login.providerSession,
		};
	}

	async logout(providerId: string, logoutToken: unknown): Promise<number> {
		const provider = providerId.length <= 64 ? await this.repository.provider(providerId) : null;

		if (!provider || typeof logoutToken !== "string" || logoutToken.length > 65536) {
			throw new SsoError("Logout request is invalid", 400);
		}

		try {
			const request = await (await this.#client(provider)).verifyLogoutToken(logoutToken);
			return await this.repository.endProviderSessions(provider.id, request.subject, request.sessionId);
		} catch (error) {
			throw new SsoError(error instanceof OidcError ? error.message : "Logout request is invalid", 400);
		}
	}
}
