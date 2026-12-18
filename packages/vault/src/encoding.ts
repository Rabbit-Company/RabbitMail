const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeUtf8(value: string): Uint8Array {
	return encoder.encode(value);
}

export function decodeUtf8(value: Uint8Array): string {
	return decoder.decode(value);
}

export function encodeBase64Url(value: Uint8Array): string {
	let binary = "";

	for (let offset = 0; offset < value.length; offset += 32_768) {
		binary += String.fromCharCode(...value.subarray(offset, offset + 32_768));
	}

	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export function decodeBase64Url(value: string): Uint8Array {
	if (!/^[a-zA-Z0-9_-]*$/u.test(value)) {
		throw new TypeError("Invalid Base64URL value");
	}

	const padding = "=".repeat((4 - (value.length % 4)) % 4);
	const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/") + padding);
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function decodeHex(value: string): Uint8Array {
	if (!/^[0-9a-f]+$/iu.test(value) || value.length % 2 !== 0) {
		throw new TypeError("Invalid hexadecimal value");
	}

	const output = new Uint8Array(value.length / 2);

	for (let index = 0; index < output.length; index += 1) {
		output[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
	}

	return output;
}

export function toArrayBuffer(value: Uint8Array): ArrayBuffer {
	return Uint8Array.from(value).buffer;
}

export function randomBytes(length: number): Uint8Array {
	return crypto.getRandomValues(new Uint8Array(length));
}

export function erase(value: Uint8Array): void {
	value.fill(0);
}
