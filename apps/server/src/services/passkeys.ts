import {
	WebAuthn,
	WebAuthnError,
	type AuthenticationResponseJSON,
	type CreationOptionsJSON,
	type RegistrationResponseJSON,
	type RequestOptionsJSON,
} from "@rabbit-company/webauthn";
import { MAX_PASSKEYS, type Passkey, type PasskeyOwner, type PasskeyRepository } from "../database/passkey-repository.ts";

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGES = 10_000;
const TIMEOUT_MS = 120_000;
const NATIVE_HOSTS = new Set(["tauri.localhost"]);

type Purpose = "register" | "sign-in";

interface PendingChallenge {
	purpose: Purpose;
	ownerKind: PasskeyOwner["kind"];
	ownerId: string | null;
	origin: string;
	rpId: string;
	expiresAt: number;
}

export class PasskeyError extends Error {
	readonly status: number;

	constructor(message: string, status = 400) {
		super(message);
		this.name = "PasskeyError";
		this.status = status;
	}
}

export interface PasskeyServiceOptions {
	now?: () => number;
}

export function userHandle(owner: PasskeyOwner): string {
	return Buffer.from(`${owner.kind === "account" ? "a" : "m"}:${owner.id}`, "utf8").toString("base64url");
}

function relyingParty(origin: string | null): { origin: string; rpId: string } {
	if (!origin) {
		throw new PasskeyError("Passkeys need a browser request with an Origin header");
	}

	let url: URL;

	try {
		url = new URL(origin);
	} catch {
		throw new PasskeyError("Origin is not allowed", 403);
	}

	const rpId = url.hostname.toLowerCase();
	const secure = url.protocol === "https:" || (url.protocol === "http:" && (rpId === "localhost" || rpId.endsWith(".localhost")));

	if (!secure || NATIVE_HOSTS.has(rpId) || url.origin !== origin) {
		throw new PasskeyError("Passkeys work in a browser that opens RabbitMail at an https address");
	}

	if (rpId.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/u.test(rpId)) {
		throw new PasskeyError("Passkeys need RabbitMail to be opened at a domain name, not a network address");
	}

	return { origin, rpId };
}

export class PasskeyService {
	readonly #repository: PasskeyRepository;
	readonly #now: () => number;
	readonly #challenges = new Map<string, PendingChallenge>();

	constructor(repository: PasskeyRepository, options: PasskeyServiceOptions = {}) {
		this.#repository = repository;
		this.#now = options.now ?? Date.now;
	}

	get repository(): PasskeyRepository {
		return this.#repository;
	}

	async registrationOptions(owner: PasskeyOwner, origin: string | null, name: string, displayName: string): Promise<CreationOptionsJSON> {
		const party = relyingParty(origin);
		const existing = await this.#repository.list(owner);

		if (existing.length >= MAX_PASSKEYS) {
			throw new PasskeyError(`At most ${MAX_PASSKEYS} passkeys can be added. Remove one first`, 409);
		}

		const { options, challenge } = this.#webauthn(party).registrationOptions({
			user: { id: userHandle(owner), name, displayName },
			excludeCredentials: existing
				.filter((passkey) => passkey.rpId === party.rpId)
				.map((passkey) => ({ id: passkey.credentialId, transports: passkey.transports })),
			userVerification: "required",
			residentKey: "required",
		});
		this.#remember(challenge, { purpose: "register", ownerKind: owner.kind, ownerId: owner.id, ...party });
		return options;
	}

	async register(owner: PasskeyOwner, origin: string | null, response: unknown, label: string): Promise<Passkey> {
		const party = relyingParty(origin);
		const registration = this.#registrationResponse(response);
		const challenge = this.#challengeOf(registration.response.clientDataJSON);
		this.#take(challenge, { purpose: "register", ownerKind: owner.kind, ownerId: owner.id, ...party });

		try {
			const credential = await this.#webauthn(party).verifyRegistration(registration, { challenge, userVerification: "required" });
			return await this.#repository.add(owner, {
				credentialId: credential.id,
				publicKey: credential.publicKey,
				algorithm: credential.algorithm,
				signCount: credential.signCount,
				transports: credential.transports,
				rpId: party.rpId,
				label,
				backedUp: credential.backedUp,
			});
		} catch (error) {
			throw this.#failure(error);
		}
	}

	signInOptions(kind: PasskeyOwner["kind"], origin: string | null): RequestOptionsJSON {
		const party = relyingParty(origin);
		const { options, challenge } = this.#webauthn(party).authenticationOptions({ userVerification: "required" });
		this.#remember(challenge, { purpose: "sign-in", ownerKind: kind, ownerId: null, ...party });
		return options;
	}

	async signIn(kind: PasskeyOwner["kind"], origin: string | null, response: unknown): Promise<{ passkey: Passkey; verified: boolean }> {
		const party = relyingParty(origin);
		const assertion = this.#authenticationResponse(response);
		const challenge = this.#challengeOf(assertion.response.clientDataJSON);
		this.#take(challenge, { purpose: "sign-in", ownerKind: kind, ownerId: null, ...party });
		const passkey = await this.#repository.findByCredential(assertion.rawId);

		if (!passkey || passkey.owner.kind !== kind || passkey.rpId !== party.rpId) {
			throw new PasskeyError(
				kind === "account"
					? "This passkey is not set up to sign in here. Sign in with your password, then add the passkey under Settings, Security"
					: "This passkey is not set up to sign in to the console",
				401,
			);
		}

		try {
			const result = await this.#webauthn(party).verifyAuthentication(assertion, {
				challenge,
				credential: { id: passkey.credentialId, publicKey: passkey.publicKey, signCount: passkey.signCount },
				userVerification: "required",
				userHandle: userHandle(passkey.owner),
			});

			if (!(await this.#repository.recordUse(passkey.id, passkey.signCount, result.signCount, result.backedUp))) {
				throw new PasskeyError("This passkey was used at the same moment somewhere else. Try again", 409);
			}

			return { passkey, verified: true };
		} catch (error) {
			if (error instanceof WebAuthnError && error.code !== "challenge-mismatch") {
				return { passkey, verified: false };
			}

			throw this.#failure(error);
		}
	}

	#webauthn(party: { origin: string; rpId: string }): WebAuthn {
		return new WebAuthn({ rpId: party.rpId, rpName: "RabbitMail", origins: [party.origin], timeout: TIMEOUT_MS });
	}

	#prune(now: number): void {
		for (const [challenge, pending] of this.#challenges) {
			if (pending.expiresAt > now) {
				break;
			}

			this.#challenges.delete(challenge);
		}

		while (this.#challenges.size >= MAX_CHALLENGES) {
			this.#challenges.delete(this.#challenges.keys().next().value!);
		}
	}

	#remember(challenge: string, pending: Omit<PendingChallenge, "expiresAt">): void {
		const now = this.#now();
		this.#prune(now);
		this.#challenges.set(challenge, { ...pending, expiresAt: now + CHALLENGE_TTL_MS });
	}

	#take(challenge: string, expected: Omit<PendingChallenge, "expiresAt">): void {
		const pending = this.#challenges.get(challenge);
		this.#challenges.delete(challenge);

		if (
			!pending ||
			pending.expiresAt <= this.#now() ||
			pending.purpose !== expected.purpose ||
			pending.ownerKind !== expected.ownerKind ||
			pending.ownerId !== expected.ownerId ||
			pending.origin !== expected.origin
		) {
			throw new PasskeyError("The passkey request expired. Try again");
		}
	}

	#challengeOf(clientDataJSON: string): string {
		try {
			const data = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { challenge?: unknown };

			if (typeof data.challenge === "string" && /^[A-Za-z0-9_-]{16,128}$/u.test(data.challenge)) {
				return data.challenge;
			}
		} catch {}

		throw new PasskeyError("The passkey response is invalid");
	}

	#registrationResponse(value: unknown): RegistrationResponseJSON {
		const record = value as RegistrationResponseJSON | null;

		if (
			!record ||
			typeof record !== "object" ||
			record.type !== "public-key" ||
			typeof record.id !== "string" ||
			typeof record.rawId !== "string" ||
			typeof record.response?.clientDataJSON !== "string" ||
			typeof record.response.attestationObject !== "string" ||
			(record.response.transports !== undefined && (!Array.isArray(record.response.transports) || record.response.transports.length > 10))
		) {
			throw new PasskeyError("The passkey response is invalid");
		}

		return {
			id: record.id,
			rawId: record.rawId,
			type: "public-key",
			response: {
				clientDataJSON: record.response.clientDataJSON,
				attestationObject: record.response.attestationObject,
				transports: (record.response.transports ?? []).filter((transport): transport is string => typeof transport === "string"),
			},
		};
	}

	#authenticationResponse(value: unknown): AuthenticationResponseJSON {
		const record = value as AuthenticationResponseJSON | null;

		if (
			!record ||
			typeof record !== "object" ||
			record.type !== "public-key" ||
			typeof record.id !== "string" ||
			typeof record.rawId !== "string" ||
			record.rawId.length > 1400 ||
			typeof record.response?.clientDataJSON !== "string" ||
			typeof record.response.authenticatorData !== "string" ||
			typeof record.response.signature !== "string" ||
			(record.response.userHandle !== undefined && record.response.userHandle !== null && typeof record.response.userHandle !== "string")
		) {
			throw new PasskeyError("The passkey response is invalid");
		}

		return {
			id: record.id,
			rawId: record.rawId,
			type: "public-key",
			response: {
				clientDataJSON: record.response.clientDataJSON,
				authenticatorData: record.response.authenticatorData,
				signature: record.response.signature,
				userHandle: record.response.userHandle ?? null,
			},
		};
	}

	#failure(error: unknown): Error {
		if (error instanceof PasskeyError) {
			return error;
		}

		if (error instanceof WebAuthnError) {
			const messages: Partial<Record<WebAuthnError["code"], string>> = {
				"origin-mismatch": "The passkey was made for a different address",
				"rp-mismatch": "The passkey was made for a different address",
				"user-not-verified": "The passkey did not check your fingerprint, face or PIN. Set one up on the device and try again",
				"unsupported-algorithm": "This passkey uses a signature type RabbitMail does not support",
				"counter-regressed": "This passkey reported an old use count. It may have been copied, so it was not accepted",
			};
			return new PasskeyError(messages[error.code] ?? "The passkey response is invalid");
		}

		if (error instanceof Error && (error.name === "PasskeyLimitError" || error.name === "PasskeyExistsError")) {
			return new PasskeyError(error.message, 409);
		}

		return error instanceof Error ? error : new Error(String(error));
	}
}
