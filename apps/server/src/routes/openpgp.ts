import type { Context, Web } from "@rabbit-company/web";
import { exportPublicKey, hasSecret, readKey, readKeys, summarize, wkdHash, type PgpKey } from "@rabbitmail/openpgp";
import { httpsGet } from "@rabbitmail/smtp";
import type { DomainRepository } from "../database/domain-repository.ts";
import { MAX_PUBLISHED_KEY_BYTES, OpenPgpKeyTakenError, type OpenPgpKeyRepository, type PublishedOpenPgpKey } from "../database/openpgp-key-repository.ts";
import { autocryptFor } from "../services/autocrypt.ts";
import {
	BODY_TOO_LARGE,
	currentAccount,
	exactRecord,
	jsonRequest,
	limitedRequestBody,
	originAllowed,
	type AuthRouteConfig,
	type AuthServices,
} from "./auth.ts";

export interface OpenPgpServices {
	openPgpKeys: OpenPgpKeyRepository;
	domains: DomainRepository;
	aliases?: { sendingAddresses(accountId: string): Promise<string[]> };
	allowPrivateKeyServers?: boolean;
	fetchKey?: (url: string) => Promise<Uint8Array | null>;
}

const MAX_KEY_REQUEST_BYTES = 256 * 1024;
const LOOKUP_CACHE_MS = 10 * 60 * 1000;
const ADDRESS = /^[^\s@<>"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const WKD_HASH = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{32}$/u;
const NOT_FOUND = { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" } };

function requestHost(context: Context): string {
	return (context.req.headers.get("host") ?? "").trim().toLowerCase().replace(/:\d+$/u, "").replace(/\.$/u, "");
}

function normalizedAddress(value: unknown): string | null {
	const address = typeof value === "string" ? value.trim().toLowerCase() : "";
	return address.length <= 320 && ADDRESS.test(address) ? address : null;
}

async function ownedAddresses(services: OpenPgpServices, accountId: string, email: string): Promise<Set<string>> {
	return new Set([email, ...((await services.aliases?.sendingAddresses(accountId)) ?? [])].map((address) => address.toLowerCase()));
}

async function describe(entries: PublishedOpenPgpKey[]) {
	return Promise.all(
		entries.map(async (entry) => ({
			email: entry.email,
			fingerprint: entry.fingerprint,
			updatedAt: entry.updatedAt,
			autocrypt: (await autocryptFor(entry.email, entry.publicKey)).value !== null,
		})),
	);
}

function usableFor(key: PgpKey, email: string): boolean {
	const summary = summarize(key);
	return !summary.revoked && !summary.expired && summary.canEncrypt && summary.emails.includes(email);
}

async function defaultFetch(url: string, allowPrivateHosts: boolean): Promise<Uint8Array | null> {
	try {
		const response = await httpsGet(url, { allowPrivateHosts, timeoutMs: 6000, maxBytes: MAX_PUBLISHED_KEY_BYTES, accept: "application/octet-stream" });
		return response.status === 200 && response.body.length > 0 ? response.body : null;
	} catch {
		return null;
	}
}

export function registerOpenPgpRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & OpenPgpServices): void {
	const fetchKey = services.fetchKey ?? ((url: string) => defaultFetch(url, services.allowPrivateKeyServers ?? false));
	const lookups = new Map<string, { at: number; key: string | null; source: "local" | "wkd" | null }>();

	const servedKey = async (domainName: string, hash: string, local: string | null): Promise<Response> => {
		const domain = await services.domains.findByName(domainName).catch(() => null);

		if (!domain?.verifiedAt || !WKD_HASH.test(hash)) {
			return new Response("Not found\n", NOT_FOUND);
		}

		const entries = await services.openPgpKeys.findByHash(domain.name, hash);
		const wanted = local === null ? entries : entries.filter((entry) => entry.email === `${local.toLowerCase()}@${domain.name}`);

		for (const entry of wanted) {
			const owner = await services.accounts.findById(entry.accountId);

			if (owner && (await ownedAddresses(services, owner.id, owner.email)).has(entry.email)) {
				return new Response(Uint8Array.from(entry.publicKey), {
					headers: {
						"Content-Type": "application/octet-stream",
						"Access-Control-Allow-Origin": "*",
						"Cache-Control": "max-age=3600",
					},
				});
			}
		}

		return new Response("Not found\n", NOT_FOUND);
	};

	const policy = async (domainName: string): Promise<Response> => {
		const domain = await services.domains.findByName(domainName).catch(() => null);
		return domain?.verifiedAt
			? new Response("", { headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "max-age=3600" } })
			: new Response("Not found\n", NOT_FOUND);
	};

	app.get("/.well-known/openpgpkey/policy", async (context) => policy(requestHost(context)));
	app.get("/.well-known/openpgpkey/hu/:hash", async (context) => servedKey(requestHost(context), context.params.hash ?? "", context.query().get("l")));
	app.get("/.well-known/openpgpkey/:domain/policy", async (context) => {
		const host = requestHost(context);
		const domain = (context.params.domain ?? "").toLowerCase();
		return host === `openpgpkey.${domain}` ? policy(domain) : new Response("Not found\n", NOT_FOUND);
	});
	app.get("/.well-known/openpgpkey/:domain/hu/:hash", async (context) => {
		const host = requestHost(context);
		const domain = (context.params.domain ?? "").toLowerCase();
		return host === `openpgpkey.${domain}` ? servedKey(domain, context.params.hash ?? "", context.query().get("l")) : new Response("Not found\n", NOT_FOUND);
	});

	app.get("/api/v1/openpgp/published", async (context) => {
		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		return context.json({ published: await describe(await services.openPgpKeys.list(owner.id)) }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/openpgp/published", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const raw = await limitedRequestBody(context, MAX_KEY_REQUEST_BYTES);
		const body = raw === BODY_TOO_LARGE ? null : exactRecord(raw, ["publicKey"]);

		if (!body || typeof body.publicKey !== "string") {
			return context.json({ error: "Send one public key as publicKey" }, 400);
		}

		let key: PgpKey;

		try {
			key = await readKey(body.publicKey);
		} catch {
			return context.json({ error: "The public key could not be read" }, 400);
		}

		const summary = summarize(key);

		if (hasSecret(key)) {
			return context.json({ error: "Publish only the public key, never the private key" }, 400);
		}

		if (summary.revoked || summary.expired || !summary.canEncrypt) {
			return context.json({ error: "This key is revoked, expired or cannot encrypt" }, 400);
		}

		const owned = await ownedAddresses(services, owner.id, owner.email);
		const addresses = summary.emails.filter((email) => owned.has(email));

		if (addresses.length === 0) {
			return context.json({ error: "The key must name one of your own addresses" }, 400);
		}

		const binary = exportPublicKey(key, true);

		try {
			await services.openPgpKeys.publish(
				owner.id,
				await Promise.all(addresses.map(async (email) => ({ email, wkdHash: await wkdHash(email.slice(0, email.lastIndexOf("@"))) }))),
				summary.fingerprint,
				binary,
			);
		} catch (error) {
			if (error instanceof OpenPgpKeyTakenError || error instanceof RangeError) {
				return context.json({ error: error.message }, 409);
			}

			throw error;
		}

		for (const email of addresses) {
			lookups.delete(email);
		}

		return context.json({ published: await describe(await services.openPgpKeys.list(owner.id)) }, 200, { "Cache-Control": "no-store" });
	});

	app.delete("/api/v1/openpgp/published/:fingerprint", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const fingerprint = (context.params.fingerprint ?? "").toUpperCase();

		if (!/^(?:[0-9A-F]{40}|[0-9A-F]{64})$/u.test(fingerprint)) {
			return context.json({ error: "The fingerprint is not valid" }, 400);
		}

		for (const entry of await services.openPgpKeys.list(owner.id)) {
			if (entry.fingerprint === fingerprint) {
				lookups.delete(entry.email);
			}
		}

		await services.openPgpKeys.remove(owner.id, fingerprint);
		return context.json({ published: await describe(await services.openPgpKeys.list(owner.id)) }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/openpgp/lookup", async (context) => {
		const owner = await currentAccount(context, services);

		if (!owner) {
			return context.json({ error: "Authentication required" }, 401);
		}

		const email = normalizedAddress(context.query().get("email"));

		if (!email) {
			return context.json({ error: "Give one email address" }, 400);
		}

		const cached = lookups.get(email);

		if (cached && Date.now() - cached.at < LOOKUP_CACHE_MS) {
			return context.json({ key: cached.key, source: cached.source }, 200, { "Cache-Control": "private, no-store" });
		}

		let found: { key: string; source: "local" | "wkd" } | null = null;
		const local = await services.openPgpKeys.find(email);

		if (local) {
			const keyOwner = await services.accounts.findById(local.accountId);

			if (keyOwner && (await ownedAddresses(services, keyOwner.id, keyOwner.email)).has(email)) {
				const key = await readKey(local.publicKey).catch(() => null);

				if (key && usableFor(key, email)) {
					found = { key: exportPublicKey(key), source: "local" };
				}
			}
		}

		if (!found) {
			const at = email.lastIndexOf("@");
			const localPart = email.slice(0, at);
			const domain = email.slice(at + 1);
			const hash = await wkdHash(localPart);
			const query = `?l=${encodeURIComponent(localPart)}`;
			const urls = [
				`https://openpgpkey.${domain}/.well-known/openpgpkey/${domain}/hu/${hash}${query}`,
				`https://${domain}/.well-known/openpgpkey/hu/${hash}${query}`,
			];

			for (const url of urls) {
				const body = await fetchKey(url);
				const keys = body ? await readKeys(body).catch(() => []) : [];
				const key = keys.find((candidate) => !hasSecret(candidate) && usableFor(candidate, email));

				if (key) {
					found = { key: exportPublicKey(key), source: "wkd" };
					break;
				}
			}
		}

		if (lookups.size > 5000) {
			lookups.clear();
		}

		lookups.set(email, { at: Date.now(), key: found?.key ?? null, source: found?.source ?? null });
		return context.json({ key: found?.key ?? null, source: found?.source ?? null }, 200, { "Cache-Control": "private, no-store" });
	});
}
