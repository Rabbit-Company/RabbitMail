import type { BinaryEnvelope, PasswordKdfParameters } from "@rabbitmail/protocol";
import { decryptAead, encryptAead } from "./aead.ts";
import { PASSWORD_KDF_POLICY } from "./constants.ts";
import { decodeBase64Url, encodeBase64Url, encodeUtf8, erase, randomBytes, toArrayBuffer } from "./encoding.ts";
import { VaultAuthenticationError } from "./errors.ts";
import { derivePasswordKey } from "./kdf.ts";

export const PROTECTED_SECRET_LENGTH = 32;
const PROTECTED_AAD = encodeUtf8("rabbitmail protected message v1");

export interface ProtectedEnvelope {
	version: 1;
	kdf: PasswordKdfParameters;
	payload: BinaryEnvelope;
}

export interface SealedProtectedMessage {
	secret: string;
	access: string;
	envelope: ProtectedEnvelope;
}

async function protectedKeys(password: string, secret: Uint8Array, kdf: PasswordKdfParameters): Promise<{ key: Uint8Array; access: string }> {
	if (secret.length !== PROTECTED_SECRET_LENGTH) {
		throw new TypeError("The link secret is invalid");
	}

	const stretched = await derivePasswordKey(password, kdf);
	const material = new Uint8Array(stretched.length + secret.length);
	material.set(stretched);
	material.set(secret, stretched.length);
	erase(stretched);

	try {
		const base = await crypto.subtle.importKey("raw", toArrayBuffer(material), "HKDF", false, ["deriveBits"]);
		const derive = async (info: string) =>
			new Uint8Array(
				await crypto.subtle.deriveBits(
					{ name: "HKDF", hash: "SHA-256", salt: toArrayBuffer(encodeUtf8("rabbitmail protected message")), info: toArrayBuffer(encodeUtf8(info)) },
					base,
					256,
				),
			);
		const key = await derive("message key");
		const access = await derive("access token");
		const token = encodeBase64Url(access);
		erase(access);
		return { key, access: token };
	} finally {
		erase(material);
	}
}

export function protectedKdf(): PasswordKdfParameters {
	return { ...PASSWORD_KDF_POLICY, salt: encodeBase64Url(randomBytes(16)) };
}

export async function sealProtectedMessage(password: string, plaintext: Uint8Array, kdf = protectedKdf()): Promise<SealedProtectedMessage> {
	const secret = randomBytes(PROTECTED_SECRET_LENGTH);
	const { key, access } = await protectedKeys(password, secret, kdf);

	try {
		const payload = await encryptAead(plaintext, key, PROTECTED_AAD);
		return { secret: encodeBase64Url(secret), access, envelope: { version: 1, kdf, payload } };
	} finally {
		erase(key);
		erase(secret);
	}
}

export async function protectedAccessToken(
	password: string,
	secret: string,
	kdf: PasswordKdfParameters,
): Promise<{ access: string; open: (envelope: ProtectedEnvelope) => Promise<Uint8Array> }> {
	const { key, access } = await protectedKeys(password, decodeBase64Url(secret), kdf);
	return {
		access,
		open: async (envelope) => {
			if (envelope.version !== 1) {
				throw new TypeError("Unsupported protected message version");
			}

			try {
				return await decryptAead(envelope.payload, key, PROTECTED_AAD);
			} catch {
				throw new VaultAuthenticationError();
			} finally {
				erase(key);
			}
		},
	};
}

export async function protectedAccessDigest(access: string): Promise<string> {
	const bytes = decodeBase64Url(access);

	if (bytes.length !== 32) {
		throw new TypeError("The access token is invalid");
	}

	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
