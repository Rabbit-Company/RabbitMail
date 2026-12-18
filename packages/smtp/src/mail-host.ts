import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function privateIpv4(address: string): boolean {
	const parts = address.split(".").map(Number);

	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
		return true;
	}

	const [first, second] = parts as [number, number, number, number];
	return (
		first === 0 ||
		first === 10 ||
		first === 127 ||
		first >= 224 ||
		(first === 169 && second === 254) ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 168)
	);
}

function privateIpv6(address: string): boolean {
	const normalized = address.toLowerCase().replace(/^\[|\]$/gu, "");

	if (normalized === "::" || normalized === "::1" || normalized.startsWith("::ffff:")) {
		return true;
	}

	if (/^(?:fc|fd|fe[89ab]|ff)/u.test(normalized)) {
		return true;
	}

	const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
	return mapped?.[1] ? privateIpv4(mapped[1]) : false;
}

function privateAddress(address: string): boolean {
	const family = isIP(address);
	return family === 4 ? privateIpv4(address) : family === 6 ? privateIpv6(address) : true;
}

export interface ResolvedMailHost {
	address: string;
	servername: string | undefined;
}

function networkHost(host: string): string {
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export async function resolveAllowedMailHost(host: string, allowPrivateHosts: boolean): Promise<ResolvedMailHost> {
	const hostname = networkHost(host);
	const servername = isIP(hostname) ? undefined : hostname;

	if (allowPrivateHosts) {
		return { address: hostname, servername };
	}

	if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
		throw new Error("Private mail server hosts are disabled");
	}

	if (isIP(hostname)) {
		if (privateAddress(hostname)) {
			throw new Error("Private mail server hosts are disabled");
		}

		return { address: hostname, servername };
	}

	const addresses = await lookup(hostname, { all: true, verbatim: true });

	if (addresses.length === 0 || addresses.some((entry) => privateAddress(entry.address))) {
		throw new Error("Mail server resolved to a private address");
	}

	return { address: addresses[0]!.address, servername };
}
