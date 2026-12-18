export function base64Url(value: Uint8Array | string): string {
	const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
	let binary = "";

	for (let offset = 0; offset < bytes.byteLength; offset += 32_768) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
	}

	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export function pem(label: string, der: Uint8Array): string {
	const encoded = btoa(String.fromCharCode(...der)).match(/.{1,64}/gu) ?? [];
	return `-----BEGIN ${label}-----\n${encoded.join("\n")}\n-----END ${label}-----\n`;
}

export function buffer(value: Uint8Array): ArrayBuffer {
	return Uint8Array.from(value).buffer;
}
