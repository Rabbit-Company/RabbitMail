import { createPrivateKey, createPublicKey } from "node:crypto";
import { createCsr } from "./csr.ts";
import { base64Url, buffer, pem } from "./encoding.ts";

export const LETS_ENCRYPT_DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory";
export const LETS_ENCRYPT_STAGING_DIRECTORY = "https://acme-staging-v02.api.letsencrypt.org/directory";

export interface AcmeDirectory {
	newNonce: string;
	newAccount: string;
	newOrder: string;
	meta?: { termsOfService?: string };
}

export interface AcmeAccount {
	url: string;
	key: JsonWebKey;
}

export interface Http01Challenge {
	domain: string;
	token: string;
	keyAuthorization: string;
}

export interface IssueOptions {
	domains: string[];
	existingPrivateKey?: string;
	setChallenge: (challenge: Http01Challenge) => void | Promise<void>;
	clearChallenge?: (challenge: Http01Challenge) => void | Promise<void>;
	pollIntervalMs?: number;
	timeoutMs?: number;
}

export interface IssuedCertificate {
	certificate: string;
	privateKey: string;
}

export interface AcmeClientOptions {
	directoryUrl?: string;
	fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

interface AcmeProblem {
	type?: string;
	detail?: string;
}

interface Order {
	status: string;
	authorizations: string[];
	finalize: string;
	certificate?: string;
	error?: AcmeProblem;
}

interface Authorization {
	status: string;
	identifier: { type: string; value: string };
	challenges: Array<{ type: string; url: string; token: string; status: string; error?: AcmeProblem }>;
}

const KEY_ALGORITHM: EcKeyGenParams = { name: "ECDSA", namedCurve: "P-256" };
const SIGNING: EcdsaParams = { name: "ECDSA", hash: "SHA-256" };

export class AcmeError extends Error {
	readonly type: string | undefined;
	readonly status: number;

	constructor(message: string, status: number, type?: string) {
		super(message);
		this.name = "AcmeError";
		this.status = status;
		this.type = type;
	}
}

function publicJwk(key: JsonWebKey): Record<string, string> {
	if (key.kty !== "EC" || key.crv !== "P-256" || !key.x || !key.y) {
		throw new TypeError("Account key must be an ECDSA P-256 key");
	}

	return { crv: key.crv, kty: key.kty, x: key.x, y: key.y };
}

export async function jwkThumbprint(key: JsonWebKey): Promise<string> {
	const canonical = JSON.stringify(publicJwk(key));
	return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical))));
}

export async function generateAccountKey(): Promise<JsonWebKey> {
	const pair = (await crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
	return await crypto.subtle.exportKey("jwk", pair.privateKey);
}

export async function certificateKeyPair(existingPrivateKey?: string): Promise<CryptoKeyPair> {
	if (!existingPrivateKey) return (await crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
	const privateKey = createPrivateKey(existingPrivateKey);
	const publicKey = createPublicKey(privateKey);
	if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
		throw new TypeError("The existing certificate key must use ECDSA P-256");
	}
	return {
		privateKey: await crypto.subtle.importKey("pkcs8", privateKey.export({ type: "pkcs8", format: "der" }), KEY_ALGORITHM, true, ["sign"]),
		publicKey: await crypto.subtle.importKey("spki", publicKey.export({ type: "spki", format: "der" }), KEY_ALGORITHM, true, ["verify"]),
	};
}

function sleep(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryAfter(response: Response, fallback: number): number {
	const header = Number(response.headers.get("retry-after"));
	return Number.isFinite(header) && header > 0 ? Math.min(header * 1000, 60_000) : fallback;
}

export class AcmeClient {
	readonly #directoryUrl: string;
	readonly #fetch: (input: string, init: RequestInit) => Promise<Response>;
	#directory: AcmeDirectory | null = null;
	#nonce: string | null = null;
	#account: AcmeAccount | null = null;
	#signingKey: CryptoKey | null = null;

	constructor(options: AcmeClientOptions = {}) {
		this.#directoryUrl = options.directoryUrl ?? LETS_ENCRYPT_DIRECTORY;
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
	}

	async directory(): Promise<AcmeDirectory> {
		if (!this.#directory) {
			const response = await this.#fetch(this.#directoryUrl, { redirect: "error" });

			if (!response.ok) {
				throw new AcmeError(`Certificate authority directory answered ${response.status}`, response.status);
			}

			this.#directory = (await response.json()) as AcmeDirectory;
		}

		return this.#directory;
	}

	async #freshNonce(): Promise<string> {
		const response = await this.#fetch((await this.directory()).newNonce, { method: "HEAD", redirect: "error" });
		const nonce = response.headers.get("replay-nonce");

		if (!nonce) {
			throw new AcmeError("Certificate authority did not provide a nonce", response.status);
		}

		return nonce;
	}

	async #signed(url: string, payload: unknown, useJwk = false, attempt = 0): Promise<Response> {
		if (!this.#account || !this.#signingKey) {
			throw new TypeError("Set or create an account first");
		}

		const nonce = this.#nonce ?? (await this.#freshNonce());
		this.#nonce = null;
		const header = {
			alg: "ES256",
			nonce,
			url,
			...(useJwk ? { jwk: publicJwk(this.#account.key) } : { kid: this.#account.url }),
		};
		const protectedHeader = base64Url(JSON.stringify(header));
		const encodedPayload = payload === undefined ? "" : base64Url(JSON.stringify(payload));
		const signature = new Uint8Array(
			await crypto.subtle.sign(SIGNING, this.#signingKey, buffer(new TextEncoder().encode(`${protectedHeader}.${encodedPayload}`))),
		);
		const response = await this.#fetch(url, {
			method: "POST",
			redirect: "error",
			headers: { "Content-Type": "application/jose+json" },
			body: JSON.stringify({ protected: protectedHeader, payload: encodedPayload, signature: base64Url(signature) }),
		});
		this.#nonce = response.headers.get("replay-nonce");

		if (response.ok) {
			return response;
		}

		const problem = (await response.json().catch(() => ({}))) as AcmeProblem;

		if (problem.type === "urn:ietf:params:acme:error:badNonce" && attempt < 3) {
			return await this.#signed(url, payload, useJwk, attempt + 1);
		}

		throw new AcmeError(problem.detail ?? `Certificate authority answered ${response.status}`, response.status, problem.type);
	}

	async #get<T>(url: string): Promise<{ body: T; response: Response }> {
		const response = await this.#signed(url, undefined);
		return { body: (await response.json()) as T, response };
	}

	async useAccount(account: AcmeAccount): Promise<void> {
		this.#account = account;
		this.#signingKey = await crypto.subtle.importKey("jwk", account.key, KEY_ALGORITHM, false, ["sign"]);
	}

	async createAccount(key: JsonWebKey, contact: string[] = []): Promise<AcmeAccount> {
		await this.useAccount({ url: "", key });
		const response = await this.#signed(
			(await this.directory()).newAccount,
			{
				termsOfServiceAgreed: true,
				...(contact.length > 0 && { contact: contact.map((email) => `mailto:${email}`) }),
			},
			true,
		);
		const url = response.headers.get("location");

		if (!url) {
			throw new AcmeError("Certificate authority did not return an account address", response.status);
		}

		const account = { url, key };
		this.#account = account;
		return account;
	}

	async #poll<T extends { status: string }>(url: string, done: (body: T) => boolean, options: { intervalMs: number; deadline: number }): Promise<T> {
		while (true) {
			const { body, response } = await this.#get<T>(url);

			if (done(body)) {
				return body;
			}

			if (Date.now() > options.deadline) {
				throw new AcmeError(`Certificate authority still reports ${body.status}`, 408);
			}

			await sleep(retryAfter(response, options.intervalMs));
		}
	}

	async issueCertificate(options: IssueOptions): Promise<IssuedCertificate> {
		if (!this.#account?.url) {
			throw new TypeError("Set or create an account first");
		}

		const intervalMs = options.pollIntervalMs ?? 2000;
		const deadline = Date.now() + (options.timeoutMs ?? 5 * 60_000);
		const orderResponse = await this.#signed((await this.directory()).newOrder, {
			identifiers: options.domains.map((value) => ({ type: "dns", value })),
		});
		const orderUrl = orderResponse.headers.get("location");
		let order = (await orderResponse.json()) as Order;

		if (!orderUrl) {
			throw new AcmeError("Certificate authority did not return an order address", orderResponse.status);
		}

		const thumbprint = await jwkThumbprint(this.#account.key);

		for (const authorizationUrl of order.authorizations) {
			const { body: authorization } = await this.#get<Authorization>(authorizationUrl);

			if (authorization.status === "valid") {
				continue;
			}

			const challenge = authorization.challenges.find((candidate) => candidate.type === "http-01");

			if (!challenge) {
				throw new AcmeError(`No HTTP challenge offered for ${authorization.identifier.value}`, 400);
			}

			const pending: Http01Challenge = {
				domain: authorization.identifier.value,
				token: challenge.token,
				keyAuthorization: `${challenge.token}.${thumbprint}`,
			};
			await options.setChallenge(pending);

			try {
				await this.#signed(challenge.url, {});
				const result = await this.#poll<Authorization>(authorizationUrl, (body) => body.status !== "pending" && body.status !== "processing", {
					intervalMs,
					deadline,
				});

				if (result.status !== "valid") {
					const failed = result.challenges.find((candidate) => candidate.type === "http-01")?.error;
					throw new AcmeError(`Validation of ${pending.domain} failed${failed?.detail ? `: ${failed.detail}` : ""}`, 403, failed?.type);
				}
			} finally {
				await options.clearChallenge?.(pending);
			}
		}

		const keys = await certificateKeyPair(options.existingPrivateKey);
		const csr = await createCsr(options.domains, keys);
		await this.#signed(order.finalize, { csr: base64Url(csr) });
		order = await this.#poll<Order>(orderUrl, (body) => body.status === "valid" || body.status === "invalid", { intervalMs, deadline });

		if (order.status !== "valid" || !order.certificate) {
			throw new AcmeError(order.error?.detail ?? "Certificate authority refused the order", 403, order.error?.type);
		}

		const certificate = await (await this.#signed(order.certificate, undefined)).text();
		const privateKey = pem("PRIVATE KEY", new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey)));
		return { certificate, privateKey };
	}
}
