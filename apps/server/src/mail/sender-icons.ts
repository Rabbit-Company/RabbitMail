import { X509Certificate } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import { gunzipSync } from "node:zlib";
import { httpsGet, type HttpsResponse } from "@rabbitmail/smtp";
import { BIMI_TRUSTED_ROOTS } from "./bimi-roots.ts";

export type BimiCertificate = "valid" | "invalid" | "missing";

export interface BimiIcon {
	domain: string;
	image: string;
	certificate: BimiCertificate;
	enforced: boolean;
	problem?: string;
}

export interface SenderIcon {
	address: string;
	bimi: BimiIcon | null;
	gravatar: { image: string } | null;
}

export interface SenderIconOptions {
	lookupTxt?: (name: string) => Promise<string[][]>;
	get?: (url: string, maxBytes: number, accept: string) => Promise<HttpsResponse>;
	roots?: string[];
	now?: () => number;
	allowPrivateHosts?: boolean;
}

const MAX_LOGO_BYTES = 64 * 1024;
const MAX_CERTIFICATE_BYTES = 64 * 1024;
const MAX_GRAVATAR_BYTES = 100 * 1024;
const FOUND_TTL = 24 * 60 * 60 * 1000;
const MISSING_TTL = 6 * 60 * 60 * 1000;
const FAILED_TTL = 30 * 60 * 1000;
const CACHE_ENTRIES = 10_000;
const BIMI_EKU = "1.3.6.1.5.5.7.3.31";
const LOGOTYPE_OID = "1.3.6.1.5.5.7.1.12";
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const ADDRESS = /^[^\s@]{1,64}@[^\s@]{1,253}$/u;

class TtlCache<T> {
	readonly #entries = new Map<string, { expires: number; value: T }>();

	get(key: string, now: number): T | undefined {
		const entry = this.#entries.get(key);

		if (!entry || entry.expires <= now) {
			this.#entries.delete(key);
			return undefined;
		}

		return entry.value;
	}

	set(key: string, value: T, expires: number): void {
		this.#entries.delete(key);

		if (this.#entries.size >= CACHE_ENTRIES) {
			this.#entries.delete(this.#entries.keys().next().value as string);
		}

		this.#entries.set(key, { expires, value });
	}
}

interface Tlv {
	tag: number;
	start: number;
	end: number;
}

function readTlv(bytes: Uint8Array, offset: number): Tlv & { next: number } {
	const tag = bytes[offset]!;
	let length = bytes[offset + 1]!;
	let start = offset + 2;

	if (length & 0x80) {
		const count = length & 0x7f;

		if (count < 1 || count > 4) {
			throw new RangeError("Unsupported DER length");
		}

		length = 0;

		for (let index = 0; index < count; index++) {
			length = length * 256 + bytes[start + index]!;
		}

		start += count;
	}

	const end = start + length;

	if (end > bytes.length) {
		throw new RangeError("Truncated DER value");
	}

	return { tag, start, end, next: end };
}

function children(bytes: Uint8Array, parent: Tlv): Tlv[] {
	const result: Tlv[] = [];
	let offset = parent.start;

	while (offset < parent.end) {
		const child = readTlv(bytes, offset);
		result.push(child);
		offset = child.next;
	}

	return result;
}

function oidText(bytes: Uint8Array, node: Tlv): string {
	const values: number[] = [];
	let current = 0;

	for (let index = node.start; index < node.end; index++) {
		current = current * 128 + (bytes[index]! & 0x7f);

		if (!(bytes[index]! & 0x80)) {
			values.push(current);
			current = 0;
		}
	}

	const first = values.shift() ?? 0;
	return [Math.min(2, Math.floor(first / 40)), first - Math.min(2, Math.floor(first / 40)) * 40, ...values].join(".");
}

function extensionValue(der: Uint8Array, oid: string): Uint8Array | null {
	const certificate = readTlv(der, 0);
	const tbs = children(der, certificate)[0];

	if (!tbs) {
		return null;
	}

	const wrapper = children(der, tbs).find((node) => node.tag === 0xa3);
	const list = wrapper ? children(der, wrapper)[0] : undefined;

	for (const extension of list ? children(der, list) : []) {
		const parts = children(der, extension);

		if (parts[0]?.tag === 0x06 && oidText(der, parts[0]) === oid) {
			const value = parts[parts.length - 1]!;
			return der.subarray(value.start, value.end);
		}
	}

	return null;
}

function findDataUri(bytes: Uint8Array, node: Tlv): string | null {
	if (node.tag === 0x16) {
		const text = new TextDecoder("latin1").decode(bytes.subarray(node.start, node.end));
		return text.startsWith("data:") ? text : null;
	}

	if (node.tag & 0x20) {
		for (const child of children(bytes, node)) {
			const found = findDataUri(bytes, child);

			if (found) {
				return found;
			}
		}
	}

	return null;
}

export function certificateLogo(certificate: X509Certificate): string | null {
	const value = extensionValue(new Uint8Array(certificate.raw), LOGOTYPE_OID);

	if (!value) {
		return null;
	}

	const uri = findDataUri(value, readTlv(value, 0));
	const match = uri && /^data:image\/svg\+xml(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/u.exec(uri);

	if (!match) {
		return null;
	}

	const data = Buffer.from(match[1]!.replace(/\s+/gu, ""), "base64");

	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(
			data[0] === 0x1f && data[1] === 0x8b ? gunzipSync(data, { maxOutputLength: MAX_LOGO_BYTES }) : data,
		);
	} catch {
		return null;
	}
}

export function parseBimiRecord(records: string[][]): { logo: string; authority: string } | null {
	for (const parts of records) {
		const record = parts.join("");

		if (!/^v=BIMI1(?:;|$)/iu.test(record.trim())) {
			continue;
		}

		const tags = new Map(
			record
				.split(";")
				.map((part) => part.trim())
				.filter(Boolean)
				.map((part) => {
					const equals = part.indexOf("=");
					return [part.slice(0, equals).trim().toLowerCase(), part.slice(equals + 1).trim()] as const;
				}),
		);
		const logo = tags.get("l") ?? "";

		return logo.startsWith("https://") ? { logo, authority: (tags.get("a") ?? "").startsWith("https://") ? tags.get("a")! : "" } : null;
	}

	return null;
}

export function dmarcEnforced(records: string[][]): boolean {
	for (const parts of records) {
		const record = parts.join("");

		if (!/^v=DMARC1(?:;|$)/iu.test(record.trim())) {
			continue;
		}

		const policy = /(?:^|;)\s*p\s*=\s*(\w+)/iu.exec(record)?.[1]?.toLowerCase();
		const percent = /(?:^|;)\s*pct\s*=\s*(\d+)/iu.exec(record)?.[1];
		return (policy === "quarantine" || policy === "reject") && (percent === undefined || Number(percent) === 100);
	}

	return false;
}

export function safeSvg(text: string): boolean {
	const head = text.slice(0, 2048).toLowerCase();
	const lower = text.toLowerCase();
	return (
		/<svg[\s>]/u.test(head) &&
		!lower.includes("<script") &&
		!lower.includes("<!entity") &&
		!lower.includes("<foreignobject") &&
		!/\son[a-z]+\s*=/u.test(lower) &&
		!/(?:href|src)\s*=\s*["']\s*(?!#|data:image\/)/u.test(lower)
	);
}

function organizationalDomain(domain: string): string {
	return domain.split(".").slice(-2).join(".");
}

export class SenderIconService {
	readonly #lookupTxt: (name: string) => Promise<string[][]>;
	readonly #get: (url: string, maxBytes: number, accept: string) => Promise<HttpsResponse>;
	readonly #roots: X509Certificate[];
	readonly #now: () => number;
	readonly #bimi = new TtlCache<BimiIcon | null>();
	readonly #gravatar = new TtlCache<{ image: string } | null>();
	readonly #pending = new Map<string, Promise<unknown>>();

	constructor(options: SenderIconOptions = {}) {
		this.#lookupTxt = options.lookupTxt ?? ((name) => resolveTxt(name));
		this.#get =
			options.get ?? ((url, maxBytes, accept) => httpsGet(url, { allowPrivateHosts: options.allowPrivateHosts ?? false, timeoutMs: 6000, maxBytes, accept }));
		this.#roots = (options.roots ?? BIMI_TRUSTED_ROOTS).map((pem) => new X509Certificate(pem));
		this.#now = options.now ?? Date.now;
	}

	async icons(addresses: string[], include: { bimi: boolean; gravatar: boolean }): Promise<SenderIcon[]> {
		return Promise.all(
			addresses.map(async (raw) => {
				const address = raw.trim().toLowerCase();
				const domain = address.slice(address.lastIndexOf("@") + 1);

				if (!ADDRESS.test(address) || !DOMAIN.test(domain)) {
					return { address: raw, bimi: null, gravatar: null };
				}

				const bimi = include.bimi ? await this.#once(`bimi:${domain}`, () => this.#lookupBimi(domain)) : null;
				const gravatar =
					include.gravatar && (!bimi || bimi.certificate !== "valid") ? await this.#once(`gravatar:${address}`, () => this.#lookupGravatar(address)) : null;
				return { address: raw, bimi, gravatar };
			}),
		);
	}

	#once<T>(key: string, work: () => Promise<T>): Promise<T> {
		const running = this.#pending.get(key) as Promise<T> | undefined;

		if (running) {
			return running;
		}

		const promise = work().finally(() => this.#pending.delete(key));
		this.#pending.set(key, promise);
		return promise;
	}

	async #txt(name: string): Promise<string[][] | null> {
		try {
			return await this.#lookupTxt(name);
		} catch (error) {
			const code = (error as { code?: string }).code;

			if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") {
				return [];
			}

			return null;
		}
	}

	async #lookupBimi(domain: string): Promise<BimiIcon | null> {
		const now = this.#now();
		const cached = this.#bimi.get(domain, now);

		if (cached !== undefined) {
			return cached;
		}

		let failed = false;
		let result: BimiIcon | null = null;

		for (const candidate of [...new Set([domain, organizationalDomain(domain)])]) {
			const records = await this.#txt(`default._bimi.${candidate}`);

			if (records === null) {
				failed = true;
				break;
			}

			const record = parseBimiRecord(records);

			if (record) {
				result = await this.#resolveBimi(candidate, record).catch(() => {
					failed = true;
					return null;
				});
				break;
			}
		}

		this.#bimi.set(domain, result, now + (result ? FOUND_TTL : failed ? FAILED_TTL : MISSING_TTL));
		return result;
	}

	async #resolveBimi(domain: string, record: { logo: string; authority: string }): Promise<BimiIcon | null> {
		const logoResponse = await this.#get(record.logo, MAX_LOGO_BYTES, "image/svg+xml");

		if (logoResponse.status !== 200) {
			return null;
		}

		const logo = new TextDecoder("utf-8", { fatal: false }).decode(logoResponse.body);
		const enforced = dmarcEnforced((await this.#txt(`_dmarc.${domain}`)) ?? []);

		if (!record.authority) {
			return safeSvg(logo) ? { domain, image: svgDataUrl(logo), certificate: "missing", enforced } : null;
		}

		const checked = await this.#checkCertificate(domain, record.authority, logo).catch((error: unknown) => ({
			valid: false as const,
			problem: error instanceof Error ? error.message : "The certificate could not be checked",
		}));

		if (checked.valid) {
			return { domain, image: svgDataUrl(checked.logo), certificate: "valid", enforced };
		}

		return safeSvg(logo) ? { domain, image: svgDataUrl(logo), certificate: "invalid", enforced, problem: checked.problem } : null;
	}

	async #checkCertificate(domain: string, url: string, published: string): Promise<{ valid: true; logo: string } | { valid: false; problem: string }> {
		const response = await this.#get(url, MAX_CERTIFICATE_BYTES, "application/x-pem-file, application/pem-certificate-chain, */*");

		if (response.status !== 200) {
			return { valid: false, problem: "The mark certificate could not be downloaded" };
		}

		const blocks = new TextDecoder().decode(response.body).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu) ?? [];
		const chain = blocks.slice(0, 6).map((pem) => new X509Certificate(pem));
		const leaf = chain[0];

		if (!leaf) {
			return { valid: false, problem: "The mark certificate is empty" };
		}

		const now = this.#now();

		for (const certificate of chain) {
			if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) < now) {
				return { valid: false, problem: "The mark certificate is expired or not valid yet" };
			}
		}

		if (!(leaf.keyUsage ?? []).includes(BIMI_EKU)) {
			return { valid: false, problem: "The certificate is not a mark certificate" };
		}

		const names = (leaf.subjectAltName ?? "")
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part.startsWith("DNS:"))
			.map((part) => part.slice(4).toLowerCase());

		const accepted = new Set([domain, organizationalDomain(domain)].flatMap((name) => [name, `default._bimi.${name}`]));

		if (!names.some((name) => accepted.has(name))) {
			return { valid: false, problem: "The mark certificate was issued for another domain" };
		}

		for (let index = 0; index + 1 < chain.length; index++) {
			const child = chain[index]!;
			const issuer = chain[index + 1]!;

			if (this.#roots.some((root) => root.fingerprint256 === child.fingerprint256)) {
				break;
			}

			if (!issuer.ca || !child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
				return { valid: false, problem: "The certificate chain is broken" };
			}
		}

		const anchored = chain.some((certificate) =>
			this.#roots.some(
				(root) =>
					root.fingerprint256 === certificate.fingerprint256 ||
					(certificate.checkIssued(root) && certificate.verify(root.publicKey) && Date.parse(root.validTo) >= now),
			),
		);

		if (!anchored) {
			return { valid: false, problem: "The mark certificate is not issued by a trusted authority" };
		}

		const embedded = certificateLogo(leaf);

		if (!embedded) {
			return { valid: false, problem: "The mark certificate holds no logo" };
		}

		if (embedded.trim() !== published.trim()) {
			return { valid: false, problem: "The published logo does not match the certificate" };
		}

		return safeSvg(embedded) ? { valid: true, logo: embedded } : { valid: false, problem: "The certified logo is not a plain SVG image" };
	}

	async #lookupGravatar(address: string): Promise<{ image: string } | null> {
		const now = this.#now();
		const cached = this.#gravatar.get(address, now);

		if (cached !== undefined) {
			return cached;
		}

		const hash = new Bun.CryptoHasher("sha256").update(address).digest("hex");
		let result: { image: string } | null = null;
		let failed = false;

		try {
			const response = await this.#get(
				`https://gravatar.com/avatar/${hash}?s=96&d=404&r=g`,
				MAX_GRAVATAR_BYTES,
				"image/png, image/jpeg, image/webp, image/gif",
			);
			const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

			if (response.status === 200 && /^image\/(?:png|jpeg|webp|gif)$/u.test(type)) {
				result = { image: `data:${type};base64,${Buffer.from(response.body).toString("base64")}` };
			}
		} catch {
			failed = true;
		}

		this.#gravatar.set(address, result, now + (result ? FOUND_TTL : failed ? FAILED_TTL : MISSING_TTL));
		return result;
	}
}

function svgDataUrl(svg: string): string {
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
