import type { AuthenticationResponseJSON, CreationOptionsJSON, RegistrationResponseJSON, RequestOptionsJSON } from "@rabbit-company/webauthn";

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

function concat(...parts: Uint8Array[]): Uint8Array {
	const output = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
	let offset = 0;

	for (const part of parts) {
		output.set(part, offset);
		offset += part.length;
	}

	return output;
}

function head(major: number, length: number): Uint8Array {
	if (length < 24) return Uint8Array.of((major << 5) | length);
	if (length < 0x100) return Uint8Array.of((major << 5) | 24, length);
	return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff);
}

function cbor(value: Cbor): Uint8Array {
	if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
	if (typeof value === "string") {
		const bytes = new TextEncoder().encode(value);
		return concat(head(3, bytes.length), bytes);
	}
	if (value instanceof Uint8Array) return concat(head(2, value.length), value);
	return concat(head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)]));
}

function der(raw: Uint8Array): Uint8Array {
	const integer = (bytes: Uint8Array) => {
		let start = 0;
		while (start < bytes.length - 1 && bytes[start] === 0) start++;
		const trimmed = bytes.subarray(start);
		const value = trimmed[0]! & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
		return concat(Uint8Array.of(0x02, value.length), value);
	};
	const body = concat(integer(raw.subarray(0, 32)), integer(raw.subarray(32)));
	return concat(Uint8Array.of(0x30, body.length), body);
}

function b64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>));
}

export interface Tampering {
	origin?: string;
	rpId?: string;
	flags?: number;
	challenge?: string;
	userHandle?: string | null;
	signature?: (signature: Uint8Array) => Uint8Array;
	signCount?: number;
}

export class SoftwareAuthenticator {
	readonly credentialId = crypto.getRandomValues(new Uint8Array(32));
	signCount = 0;
	userHandle: string | null = null;
	#keys!: CryptoKeyPair;
	#cose!: Map<Cbor, Cbor>;

	private constructor(readonly origin: string) {}

	static async create(origin: string): Promise<SoftwareAuthenticator> {
		const authenticator = new SoftwareAuthenticator(origin);
		authenticator.#keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
		const jwk = await crypto.subtle.exportKey("jwk", authenticator.#keys.publicKey);
		authenticator.#cose = new Map<Cbor, Cbor>([
			[1, 2],
			[3, -7],
			[-1, 1],
			[-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
			[-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
		]);
		return authenticator;
	}

	get id(): string {
		return b64(this.credentialId);
	}

	async #authenticatorData(rpId: string, flags: number, signCount: number, attested: Uint8Array = new Uint8Array()): Promise<Uint8Array> {
		return concat(
			await sha256(new TextEncoder().encode(rpId)),
			Uint8Array.of(flags),
			Uint8Array.of(signCount >>> 24, (signCount >> 16) & 0xff, (signCount >> 8) & 0xff, signCount & 0xff),
			attested,
		);
	}

	#clientData(type: string, challenge: string, tampering: Tampering): Uint8Array {
		return new TextEncoder().encode(
			JSON.stringify({ type, challenge: tampering.challenge ?? challenge, origin: tampering.origin ?? this.origin, crossOrigin: false }),
		);
	}

	async register(options: CreationOptionsJSON, tampering: Tampering = {}): Promise<RegistrationResponseJSON> {
		this.userHandle = options.user.id;
		const attested = concat(new Uint8Array(16), Uint8Array.of(0, this.credentialId.length), this.credentialId, cbor(this.#cose));
		const authData = await this.#authenticatorData(tampering.rpId ?? options.rp.id, tampering.flags ?? UP | UV | AT, this.signCount, attested);
		return {
			id: this.id,
			rawId: this.id,
			type: "public-key",
			response: {
				clientDataJSON: b64(this.#clientData("webauthn.create", options.challenge, tampering)),
				attestationObject: b64(
					cbor(
						new Map<Cbor, Cbor>([
							["fmt", "none"],
							["attStmt", new Map()],
							["authData", authData],
						]),
					),
				),
				transports: ["internal", "hybrid"],
			},
			clientExtensionResults: {},
		};
	}

	async authenticate(options: RequestOptionsJSON, tampering: Tampering = {}): Promise<AuthenticationResponseJSON> {
		this.signCount = tampering.signCount ?? this.signCount + 1;
		const authData = await this.#authenticatorData(tampering.rpId ?? options.rpId, tampering.flags ?? UP | UV, this.signCount);
		const clientData = this.#clientData("webauthn.get", options.challenge, tampering);
		const raw = new Uint8Array(
			await crypto.subtle.sign(
				{ name: "ECDSA", hash: "SHA-256" },
				this.#keys.privateKey,
				concat(authData, await sha256(clientData)) as Uint8Array<ArrayBuffer>,
			),
		);
		const signature = der(raw);
		return {
			id: this.id,
			rawId: this.id,
			type: "public-key",
			response: {
				clientDataJSON: b64(clientData),
				authenticatorData: b64(authData),
				signature: b64(tampering.signature ? tampering.signature(signature) : signature),
				userHandle: tampering.userHandle === undefined ? this.userHandle : tampering.userHandle,
			},
			clientExtensionResults: {},
		};
	}
}
