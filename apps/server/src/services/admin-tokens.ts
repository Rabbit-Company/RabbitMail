import { BlockList, isIP } from "node:net";
import { sha256Hex } from "../database/api-key-repository.ts";
import type { AdminToken, AdminTokenRepository } from "../database/admin-token-repository.ts";

export const ADMIN_TOKEN_AREAS = [
	{ id: "mailboxes", label: "Mailboxes", description: "Mailboxes, aliases, invitations and shared mailboxes" },
	{ id: "domains", label: "Domains", description: "Domains, DNS checks, DANE, MTA-STS, domain setups and domain managers" },
	{ id: "delivery", label: "Delivery", description: "Outgoing queue, mail trace and blocklist checks" },
	{ id: "monitoring", label: "Monitoring", description: "Overview, activity graphs, audit log and edge server status" },
	{
		id: "settings",
		label: "Settings",
		description: "Server, mail app and metrics settings. Spam filter and relay settings can be read but only changed in the console",
	},
] as const;

export type AdminTokenArea = (typeof ADMIN_TOKEN_AREAS)[number]["id"];
export type AdminTokenLevel = "read" | "write";
export type AdminTokenScope = `${AdminTokenArea}:${AdminTokenLevel}`;

export const ADMIN_TOKEN_EXPIRY_DAYS = [7, 30, 90, 365] as const;
export const MAX_ALLOWED_ADDRESSES = 20;

const AREAS = new Set<string>(ADMIN_TOKEN_AREAS.map((area) => area.id));
const SECRET = /^rma_[A-Za-z0-9_-]{43}$/u;
const NAME_LIMIT = 64;
const FAILURE_LIMIT = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const FAILURE_TRACKING_LIMIT = 10_000;
const USE_WRITE_INTERVAL_MS = 60 * 1000;
const MAX_TRACKED_TOKENS = 1000;

export interface AdminTokenRoute {
	method: string;
	path: string;
	pattern: RegExp;
	scope: AdminTokenScope | null;
}

function route(method: string, path: string, scope: AdminTokenScope | null): AdminTokenRoute {
	return { method, path, pattern: new RegExp(`^${path.replace(/:[a-zA-Z]+/gu, "[^/]+")}$`, "u"), scope };
}

const ADMIN = "/api/v1/admin";

export const ADMIN_TOKEN_ROUTES: readonly AdminTokenRoute[] = [
	route("GET", `${ADMIN}/session`, null),

	route("GET", `${ADMIN}/overview`, "monitoring:read"),
	route("GET", `${ADMIN}/activity`, "monitoring:read"),
	route("GET", `${ADMIN}/stats`, "monitoring:read"),
	route("GET", `${ADMIN}/audit-log`, "monitoring:read"),
	route("GET", `${ADMIN}/edges`, "monitoring:read"),
	route("GET", `${ADMIN}/edges/:id/activity`, "monitoring:read"),
	route("GET", `${ADMIN}/cluster`, "monitoring:read"),

	route("GET", `${ADMIN}/queue`, "delivery:read"),
	route("GET", `${ADMIN}/mail-trace`, "delivery:read"),
	route("GET", `${ADMIN}/blocklists`, "delivery:read"),
	route("POST", `${ADMIN}/queue/retry`, "delivery:write"),
	route("POST", `${ADMIN}/queue/remove`, "delivery:write"),
	route("POST", `${ADMIN}/blocklists/check`, "delivery:write"),

	route("GET", `${ADMIN}/mailboxes`, "mailboxes:read"),
	route("GET", `${ADMIN}/mailboxes/:id`, "mailboxes:read"),
	route("GET", `${ADMIN}/invitations`, "mailboxes:read"),
	route("GET", `${ADMIN}/shared-mailboxes`, "mailboxes:read"),
	route("POST", `${ADMIN}/mailboxes`, "mailboxes:write"),
	route("PUT", `${ADMIN}/mailboxes/:id/limits`, "mailboxes:write"),
	route("PUT", `${ADMIN}/mailboxes/:id/status`, "mailboxes:write"),
	route("POST", `${ADMIN}/mailboxes/:id/password`, "mailboxes:write"),
	route("POST", `${ADMIN}/mailboxes/:id/aliases`, "mailboxes:write"),
	route("DELETE", `${ADMIN}/mailboxes/:id/aliases/:address`, "mailboxes:write"),
	route("POST", `${ADMIN}/mailboxes/:id/two-factor/disable`, "mailboxes:write"),
	route("DELETE", `${ADMIN}/mailboxes/:id`, "mailboxes:write"),
	route("DELETE", `${ADMIN}/invitations/:id`, "mailboxes:write"),
	route("POST", `${ADMIN}/shared-mailboxes`, "mailboxes:write"),
	route("PUT", `${ADMIN}/shared-mailboxes/:id`, "mailboxes:write"),
	route("POST", `${ADMIN}/shared-mailboxes/:id/members`, "mailboxes:write"),
	route("DELETE", `${ADMIN}/shared-mailboxes/:id/members/:member`, "mailboxes:write"),

	route("GET", `${ADMIN}/domains`, "domains:read"),
	route("GET", `${ADMIN}/domains/:id/dns-check`, "domains:read"),
	route("GET", `${ADMIN}/domains/:id/dane`, "domains:read"),
	route("GET", `${ADMIN}/domain-setups`, "domains:read"),
	route("GET", `${ADMIN}/domain-manager-invitations`, "domains:read"),
	route("POST", `${ADMIN}/domains`, "domains:write"),
	route("PUT", `${ADMIN}/domains/:id`, "domains:write"),
	route("DELETE", `${ADMIN}/domains/:id`, "domains:write"),
	route("POST", `${ADMIN}/domains/:id/verify`, "domains:write"),
	route("POST", `${ADMIN}/domains/:id/endpoint-check`, "domains:write"),
	route("PUT", `${ADMIN}/domains/:id/catch-all`, "domains:write"),
	route("PUT", `${ADMIN}/domains/:id/mta-sts`, "domains:write"),
	route("PUT", `${ADMIN}/domains/:id/dane/:hostname`, "domains:write"),
	route("POST", `${ADMIN}/domains/:id/alternatives`, "domains:write"),
	route("POST", `${ADMIN}/domains/:id/alternatives/:name/verify`, "domains:write"),
	route("DELETE", `${ADMIN}/domains/:id/alternatives/:name`, "domains:write"),
	route("POST", `${ADMIN}/domains/:id/manager-invitations`, "domains:write"),
	route("DELETE", `${ADMIN}/domain-manager-invitations/:id`, "domains:write"),
	route("POST", `${ADMIN}/domain-setups`, "domains:write"),
	route("DELETE", `${ADMIN}/domain-setups/:id`, "domains:write"),

	route("GET", `${ADMIN}/settings`, "settings:read"),
	route("GET", `${ADMIN}/spam`, "settings:read"),
	route("GET", `${ADMIN}/relay`, "settings:read"),
	route("GET", `${ADMIN}/mail-apps`, "settings:read"),
	route("GET", `${ADMIN}/web-certificates`, "settings:read"),
	route("GET", `${ADMIN}/metrics`, "settings:read"),
	route("PUT", `${ADMIN}/settings`, "settings:write"),
	route("POST", `${ADMIN}/mail-apps/certificate`, "settings:write"),
	route("POST", `${ADMIN}/web-certificates/retry`, "settings:write"),
	route("PUT", `${ADMIN}/metrics`, "settings:write"),
	route("GET", `${ADMIN}/webhooks`, "settings:read"),
	route("POST", `${ADMIN}/webhooks`, "settings:write"),
	route("POST", `${ADMIN}/webhooks/:id/test`, "settings:write"),
	route("DELETE", `${ADMIN}/webhooks/:id`, "settings:write"),
];

export function adminTokenRoute(method: string, path: string): { scope: AdminTokenScope | null } | null {
	const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
	const found = ADMIN_TOKEN_ROUTES.find((candidate) => candidate.method === verb && candidate.pattern.test(path));
	return found ? { scope: found.scope } : null;
}

export function scopeAllows(granted: readonly string[], needed: AdminTokenScope | null): boolean {
	if (!needed) {
		return true;
	}

	const [area] = needed.split(":");
	return granted.includes(needed) || (needed.endsWith(":read") && granted.includes(`${area}:write`));
}

export class AdminTokenInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AdminTokenInputError";
	}
}

export function normalizeTokenName(value: unknown): string {
	const name = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";

	if (name.length < 1 || name.length > NAME_LIMIT || /\p{Cc}/u.test(name)) {
		throw new AdminTokenInputError(`Give the token a name of 1 to ${NAME_LIMIT} characters`);
	}

	return name;
}

export function normalizeScopes(value: unknown): AdminTokenScope[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > ADMIN_TOKEN_AREAS.length * 2) {
		throw new AdminTokenInputError("Choose at least one scope");
	}

	const levels = new Map<string, AdminTokenLevel>();

	for (const item of value) {
		const [area, level, extra] = typeof item === "string" ? item.split(":") : [];

		if (!area || !AREAS.has(area) || (level !== "read" && level !== "write") || extra !== undefined) {
			throw new AdminTokenInputError(`Unknown scope ${typeof item === "string" ? item.slice(0, 40) : ""}`.trim());
		}

		if (levels.get(area) !== "write") {
			levels.set(area, level);
		}
	}

	return ADMIN_TOKEN_AREAS.filter((area) => levels.has(area.id)).map((area) => `${area.id}:${levels.get(area.id)}` as AdminTokenScope);
}

export function normalizeAddresses(value: unknown): string[] {
	if (value === undefined || value === null) {
		return [];
	}

	if (!Array.isArray(value) || value.length > MAX_ALLOWED_ADDRESSES) {
		throw new AdminTokenInputError(`List at most ${MAX_ALLOWED_ADDRESSES} addresses or networks`);
	}

	const addresses: string[] = [];

	for (const item of value) {
		const text = typeof item === "string" ? item.trim().toLowerCase() : "";
		const [address = "", prefix, extra] = text.split("/");
		const family = isIP(address);
		const bits = prefix === undefined ? (family === 6 ? 128 : 32) : Number(prefix);

		if (!family || extra !== undefined || (prefix !== undefined && !/^\d{1,3}$/u.test(prefix)) || bits < 1 || bits > (family === 6 ? 128 : 32)) {
			throw new AdminTokenInputError(`${text.slice(0, 64) || "An empty line"} is not an IP address or network`);
		}

		const normalized = prefix === undefined ? address : `${address}/${bits}`;

		if (!addresses.includes(normalized)) {
			addresses.push(normalized);
		}
	}

	return addresses;
}

export function normalizeExpiry(value: unknown, now: Date): string | null {
	if (value === null) {
		return null;
	}

	if (typeof value !== "number" || !(ADMIN_TOKEN_EXPIRY_DAYS as readonly number[]).includes(value)) {
		throw new AdminTokenInputError(`Choose an expiry of ${ADMIN_TOKEN_EXPIRY_DAYS.join(", ")} days or never`);
	}

	return new Date(now.valueOf() + value * 24 * 60 * 60 * 1000).toISOString();
}

function addressList(addresses: readonly string[]): BlockList {
	const list = new BlockList();

	for (const entry of addresses) {
		const [address = "", prefix] = entry.split("/");
		const type = isIP(address) === 6 ? "ipv6" : "ipv4";

		if (prefix === undefined) {
			list.addAddress(address, type);
		} else {
			list.addSubnet(address, Number(prefix), type);
		}
	}

	return list;
}

function plainAddress(address: string): string {
	const trimmed = address.trim().toLowerCase();
	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(trimmed);
	return mapped?.[1] ?? trimmed;
}

export function addressAllowed(addresses: readonly string[], address: string): boolean {
	if (addresses.length === 0) {
		return true;
	}

	const plain = plainAddress(address);
	const family = isIP(plain);
	return family !== 0 && addressList(addresses).check(plain, family === 6 ? "ipv6" : "ipv4");
}

export interface AdminTokenView {
	id: string;
	name: string;
	prefix: string;
	scopes: string[];
	allowedAddresses: string[];
	createdAt: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	lastUsedAddress: string | null;
	expired: boolean;
}

export function adminTokenView(token: AdminToken, now = new Date()): AdminTokenView {
	return {
		id: token.id,
		name: token.name,
		prefix: token.prefix,
		scopes: token.scopes,
		allowedAddresses: token.allowedAddresses,
		createdAt: token.createdAt,
		expiresAt: token.expiresAt,
		lastUsedAt: token.lastUsedAt,
		lastUsedAddress: token.lastUsedAddress,
		expired: token.expiresAt !== null && token.expiresAt <= now.toISOString(),
	};
}

export type AdminTokenCheck = { ok: true; token: AdminToken } | { ok: false; status: 401 | 403 | 429; error: string };

export interface AdminTokenServiceOptions {
	now?: () => Date;
	onFailure?: (address: string) => void;
}

export function bearerToken(request: Request): string | null {
	const header = request.headers.get("authorization");
	const match = header ? /^Bearer[ \t]+(\S+)[ \t]*$/iu.exec(header) : null;
	return match?.[1] ?? null;
}

export class AdminTokenService {
	readonly repository: AdminTokenRepository;
	readonly #now: () => Date;
	readonly #onFailure: (address: string) => void;
	readonly #checks = new WeakMap<Request, Promise<AdminTokenCheck>>();
	readonly #failures = new Map<string, { count: number; resetAt: number }>();
	readonly #lastWrites = new Map<string, { at: number; address: string }>();

	constructor(repository: AdminTokenRepository, options: AdminTokenServiceOptions = {}) {
		this.repository = repository;
		this.#now = options.now ?? (() => new Date());
		this.#onFailure = options.onFailure ?? (() => undefined);
	}

	async create(
		administratorId: string,
		input: { name: unknown; scopes: unknown; expiresInDays: unknown; allowedAddresses: unknown },
	): Promise<{ token: AdminTokenView; secret: string }> {
		const now = this.#now();
		const name = normalizeTokenName(input.name);
		const scopes = normalizeScopes(input.scopes);
		const allowedAddresses = normalizeAddresses(input.allowedAddresses);
		const expiresAt = normalizeExpiry(input.expiresInDays, now);
		const secret = `rma_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const token = await this.repository.create(
			administratorId,
			await sha256Hex(secret),
			{ name, prefix: secret.slice(0, 12), scopes, allowedAddresses, expiresAt },
			now,
		);
		return { token: adminTokenView(token, now), secret };
	}

	async list(administratorId: string): Promise<AdminTokenView[]> {
		const now = this.#now();
		return (await this.repository.list(administratorId)).map((token) => adminTokenView(token, now));
	}

	async revoke(administratorId: string, id: string): Promise<AdminTokenView | null> {
		const token = await this.repository.remove(administratorId, id);

		if (token) {
			this.#lastWrites.delete(token.id);
		}

		return token ? adminTokenView(token, this.#now()) : null;
	}

	authorize(request: Request, address: string): Promise<AdminTokenCheck> {
		const existing = this.#checks.get(request);

		if (existing) {
			return existing;
		}

		const check = this.#authorize(request, address);
		this.#checks.set(request, check);
		return check;
	}

	#locked(address: string, now: number): boolean {
		const entry = this.#failures.get(address);

		if (entry && entry.resetAt <= now) {
			this.#failures.delete(address);
			return false;
		}

		return Boolean(entry && entry.count >= FAILURE_LIMIT);
	}

	#fail(address: string, now: number): void {
		const entry = this.#failures.get(address);

		if (entry && entry.resetAt > now) {
			entry.count += 1;
		} else {
			this.#failures.delete(address);

			if (this.#failures.size >= FAILURE_TRACKING_LIMIT) {
				for (const [key, value] of this.#failures) {
					if (value.resetAt <= now) {
						this.#failures.delete(key);
					}
				}
			}

			if (this.#failures.size >= FAILURE_TRACKING_LIMIT) {
				const oldest = this.#failures.keys().next().value;

				if (oldest !== undefined) {
					this.#failures.delete(oldest);
				}
			}

			this.#failures.set(address, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
		}

		this.#onFailure(address);
	}

	async #authorize(request: Request, address: string): Promise<AdminTokenCheck> {
		const now = this.#now();
		const at = now.valueOf();

		if (this.#locked(address, at)) {
			return { ok: false, status: 429, error: "Too many failed API token attempts, try again in 15 minutes" };
		}

		const secret = bearerToken(request);
		const token = secret && SECRET.test(secret) ? await this.repository.findByHash(await sha256Hex(secret)) : null;

		if (!token || (token.expiresAt !== null && token.expiresAt <= now.toISOString())) {
			this.#fail(address, at);
			return { ok: false, status: 401, error: "The API token is invalid or has expired" };
		}

		if (!addressAllowed(token.allowedAddresses, address)) {
			this.#fail(address, at);
			return { ok: false, status: 403, error: "This API token cannot be used from this address" };
		}

		const target = adminTokenRoute(request.method, new URL(request.url).pathname);

		if (!target) {
			return { ok: false, status: 403, error: "API tokens cannot use this endpoint. Use the console instead" };
		}

		if (!scopeAllows(token.scopes, target.scope)) {
			return { ok: false, status: 403, error: `This API token needs the ${target.scope} scope` };
		}

		await this.#recordUse(token, address, at);
		return { ok: true, token };
	}

	async #recordUse(token: AdminToken, address: string, at: number): Promise<void> {
		const last = this.#lastWrites.get(token.id);

		if (last && last.address === address && at - last.at < USE_WRITE_INTERVAL_MS) {
			return;
		}

		this.#lastWrites.set(token.id, { at, address });

		if (this.#lastWrites.size > MAX_TRACKED_TOKENS) {
			const oldest = this.#lastWrites.keys().next().value;

			if (oldest !== undefined) {
				this.#lastWrites.delete(oldest);
			}
		}

		await this.repository.recordUse(token.id, address, new Date(at));
	}
}
