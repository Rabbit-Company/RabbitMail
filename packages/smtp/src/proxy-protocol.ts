import { isIP } from "node:net";

export type ProxyHeader = { status: "incomplete" } | { status: "invalid" } | { status: "ok"; consumed: number; address: string | null };

const V1_PREFIX = Buffer.from("PROXY ");
const V1_MAX_BYTES = 107;
const V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
const V2_MAX_PAYLOAD = 2048;

function startsWith(buffer: Buffer, prefix: Buffer): "yes" | "no" | "partial" {
	const length = Math.min(buffer.length, prefix.length);

	if (!buffer.subarray(0, length).equals(prefix.subarray(0, length))) {
		return "no";
	}

	return buffer.length >= prefix.length ? "yes" : "partial";
}

function parseV1(buffer: Buffer): ProxyHeader {
	const end = buffer.indexOf("\r\n");

	if (end < 0) {
		return buffer.length >= V1_MAX_BYTES ? { status: "invalid" } : { status: "incomplete" };
	}

	if (end + 2 > V1_MAX_BYTES) {
		return { status: "invalid" };
	}

	const parts = buffer.subarray(0, end).toString("latin1").split(" ");

	if (parts[1] === "UNKNOWN") {
		return { status: "ok", consumed: end + 2, address: null };
	}

	const family = parts[1] === "TCP4" ? 4 : parts[1] === "TCP6" ? 6 : 0;
	const ports = [parts[4], parts[5]];

	if (
		parts.length !== 6 ||
		family === 0 ||
		isIP(parts[2] ?? "") !== family ||
		isIP(parts[3] ?? "") !== family ||
		ports.some((port) => !/^(?:0|[1-9]\d{0,4})$/u.test(port ?? "") || Number(port) > 65535)
	) {
		return { status: "invalid" };
	}

	return { status: "ok", consumed: end + 2, address: parts[2]!.toLowerCase() };
}

function formatIpv6(bytes: Buffer): string {
	const groups: string[] = [];

	for (let index = 0; index < 16; index += 2) {
		groups.push(bytes.readUInt16BE(index).toString(16));
	}

	return groups.join(":");
}

function parseV2(buffer: Buffer): ProxyHeader {
	if (buffer.length < 16) {
		return { status: "incomplete" };
	}

	const version = buffer[12]! >> 4;
	const command = buffer[12]! & 0x0f;
	const family = buffer[13]! >> 4;
	const transport = buffer[13]! & 0x0f;
	const length = buffer.readUInt16BE(14);

	if (version !== 2 || command > 1 || length > V2_MAX_PAYLOAD) {
		return { status: "invalid" };
	}

	if (buffer.length < 16 + length) {
		return { status: "incomplete" };
	}

	const consumed = 16 + length;

	if (command === 0 || family === 0) {
		return { status: "ok", consumed, address: null };
	}

	if (transport !== 1) {
		return { status: "invalid" };
	}

	if (family === 1 && length >= 12) {
		return { status: "ok", consumed, address: [...buffer.subarray(16, 20)].join(".") };
	}

	if (family === 2 && length >= 36) {
		return { status: "ok", consumed, address: formatIpv6(buffer.subarray(16, 32)) };
	}

	return { status: "invalid" };
}

export function parseProxyHeader(buffer: Buffer): ProxyHeader {
	const v2 = startsWith(buffer, V2_SIGNATURE);

	if (v2 === "yes") {
		return parseV2(buffer);
	}

	const v1 = startsWith(buffer, V1_PREFIX);

	if (v1 === "yes") {
		return parseV1(buffer);
	}

	return v1 === "partial" || v2 === "partial" ? { status: "incomplete" } : { status: "invalid" };
}

function addressBits(value: string): { bits: bigint; width: number } | null {
	const address = value.replace(/^\[|\]$/gu, "").toLowerCase();
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(address);
	const candidate = mapped ? mapped[1]! : address;
	const family = isIP(candidate);

	if (family === 4) {
		return {
			bits: candidate.split(".").reduce((total, part) => (total << 8n) | BigInt(part), 0n),
			width: 32,
		};
	}

	if (family !== 6) {
		return null;
	}

	const embedded = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/u.exec(candidate);
	const expanded = embedded
		? embedded[1]! +
			embedded[2]!
				.split(".")
				.map(Number)
				.reduce<string[]>((groups, part, index) => {
					if (index % 2 === 0) {
						groups.push((part << 8).toString(16));
					} else {
						groups[groups.length - 1] = (parseInt(groups.at(-1)!, 16) | part).toString(16);
					}

					return groups;
				}, [])
				.join(":")
		: candidate;
	const [head = "", tail] = expanded.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];

	if (groups.length !== 8) {
		return null;
	}

	return {
		bits: groups.reduce((total, group) => (total << 16n) | BigInt(parseInt(group || "0", 16)), 0n),
		width: 128,
	};
}

export function addressMatcher(entries: string[]): (address: string) => boolean {
	const networks = entries.map((entry) => {
		const [base = "", prefixValue] = entry.trim().split("/");
		const parsed = addressBits(base);

		if (!parsed) {
			throw new TypeError(`Address or network is invalid: ${entry}`);
		}

		const prefix = prefixValue === undefined ? parsed.width : Number(prefixValue);

		if (!/^\d+$/u.test(prefixValue ?? "0") || prefix < 0 || prefix > parsed.width) {
			throw new TypeError(`Network prefix is invalid: ${entry}`);
		}

		const shift = BigInt(parsed.width - prefix);
		return { width: parsed.width, shift, network: parsed.bits >> shift };
	});

	return (address) => {
		const parsed = addressBits(address);
		return parsed !== null && networks.some((network) => network.width === parsed.width && parsed.bits >> network.shift === network.network);
	};
}
