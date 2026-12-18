function length(size: number): Uint8Array {
	if (size < 0x80) {
		return Uint8Array.of(size);
	}

	const bytes: number[] = [];

	for (let value = size; value > 0; value = Math.floor(value / 256)) {
		bytes.unshift(value & 0xff);
	}

	return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
	const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let offset = 0;

	for (const part of parts) {
		output.set(part, offset);
		offset += part.byteLength;
	}

	return output;
}

export function tag(type: number, ...content: Uint8Array[]): Uint8Array {
	const body = concat(...content);
	return concat(Uint8Array.of(type), length(body.byteLength), body);
}

export function sequence(...content: Uint8Array[]): Uint8Array {
	return tag(0x30, ...content);
}

export function set(...content: Uint8Array[]): Uint8Array {
	return tag(0x31, ...content);
}

export function integer(value: Uint8Array): Uint8Array {
	let start = 0;

	while (start < value.byteLength - 1 && value[start] === 0) {
		start += 1;
	}

	const trimmed = value.subarray(start);
	return (trimmed[0] ?? 0) & 0x80 ? tag(0x02, Uint8Array.of(0), trimmed) : tag(0x02, trimmed);
}

export function objectIdentifier(dotted: string): Uint8Array {
	const parts = dotted.split(".").map(Number);
	const bytes = [40 * (parts[0] ?? 0) + (parts[1] ?? 0)];

	for (const part of parts.slice(2)) {
		const encoded = [part & 0x7f];

		for (let value = Math.floor(part / 128); value > 0; value = Math.floor(value / 128)) {
			encoded.unshift((value & 0x7f) | 0x80);
		}

		bytes.push(...encoded);
	}

	return tag(0x06, Uint8Array.from(bytes));
}

export function utf8String(value: string): Uint8Array {
	return tag(0x0c, new TextEncoder().encode(value));
}

export function octetString(value: Uint8Array): Uint8Array {
	return tag(0x04, value);
}

export function bitString(value: Uint8Array): Uint8Array {
	return tag(0x03, Uint8Array.of(0), value);
}
