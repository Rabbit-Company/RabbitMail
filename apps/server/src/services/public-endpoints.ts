import { resolve4, resolve6, resolveSrv, resolveTxt } from "node:dns/promises";
import { httpsGet, parseMtaStsPolicy, type HttpsResponse, type MtaStsMode } from "@rabbitmail/smtp";
import type { HostedDomain } from "../database/domain-repository.ts";
import type { PublicEndpointRepository } from "../database/public-endpoint-repository.ts";

export type EndpointName = "mta-sts" | "autoconfig" | "openpgpkey" | "autodiscover";
export type EndpointStatus = "ok" | "unpublished" | "warning" | "failed";

export interface EndpointResult {
	name: EndpointName;
	host: string;
	status: EndpointStatus;
	detail: string;
}

export interface EndpointCheck {
	checkedAt: string;
	results: EndpointResult[];
}

export interface EndpointExpectations {
	domain: string;
	mailHost: string;
	mtaSts: { mode: MtaStsMode; mx: string[] } | null;
	autoconfig: boolean;
	openpgpkey: boolean;
}

export interface PublicEndpointProbe {
	fetch(url: string): Promise<HttpsResponse>;
	addresses(host: string): Promise<string[]>;
	txt(host: string): Promise<string[]>;
	srv(host: string): Promise<string[]>;
}

const CERTIFICATE_ERRORS = new Set([
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_GET_ISSUER_CERT",
	"CERT_UNTRUSTED",
]);

const MISSING = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN"]);

function codeOf(error: unknown): string {
	return String((error as { code?: unknown } | null)?.code ?? "");
}

function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/[^\x20-\x7e]+/gu, " ")
		.trim()
		.replace(/\.+$/u, "")
		.slice(0, 200);
}

async function optional(lookup: Promise<string[]>): Promise<string[]> {
	try {
		return await lookup;
	} catch (error) {
		if (MISSING.has(codeOf(error))) {
			return [];
		}

		throw error;
	}
}

export function systemEndpointProbe(allowPrivateHosts: boolean, timeoutMs = 10_000): PublicEndpointProbe {
	return {
		fetch: (url) => httpsGet(url, { allowPrivateHosts, timeoutMs, maxBytes: 64 * 1024, accept: "*/*" }),
		addresses: async (host) => [...(await optional(resolve4(host))), ...(await optional(resolve6(host)))],
		txt: async (host) => (await optional(resolveTxt(host).then((records) => records.map((parts) => parts.join(""))))).filter(Boolean),
		srv: async (host) =>
			optional(resolveSrv(host).then((records) => records.map((record) => `${record.priority} ${record.weight} ${record.port} ${record.name.toLowerCase()}`))),
	};
}

function unreachable(host: string, mailHost: string, error: unknown): string {
	const code = codeOf(error);

	if (CERTIFICATE_ERRORS.has(code)) {
		return `${host} does not offer a trusted certificate for its name (${code}). Give this name its own certificate in your reverse proxy`;
	}

	if (/private/iu.test(messageOf(error))) {
		return `${host} resolves only to private addresses, so other servers and mail apps cannot reach it`;
	}

	if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || /did not answer/iu.test(messageOf(error))) {
		return `${host} could not be reached on port 443 (${code || messageOf(error)}). Check that it points at the same reverse proxy as ${mailHost}`;
	}

	return `${host} could not be fetched: ${messageOf(error)}`;
}

function refused(host: string, mailHost: string, response: HttpsResponse): string {
	if (response.status >= 300 && response.status < 400) {
		const location = (response.headers.get("location") ?? "").slice(0, 120);
		return `${host} answers with a redirect${location ? ` to ${location}` : ""}. Point it straight at RabbitMail without redirecting`;
	}

	return `${host} answered with status ${response.status}. Your reverse proxy probably has no site for ${host}. Add one that forwards to RabbitMail like ${mailHost}`;
}

async function fetchEndpoint(
	probe: PublicEndpointProbe,
	host: string,
	mailHost: string,
	path: string,
): Promise<{ response: HttpsResponse } | { failure: string }> {
	try {
		const response = await probe.fetch(`https://${host}${path}`);
		return response.status === 200 ? { response } : { failure: refused(host, mailHost, response) };
	} catch (error) {
		return { failure: unreachable(host, mailHost, error) };
	}
}

async function published(probe: PublicEndpointProbe, host: string): Promise<boolean | string> {
	try {
		return (await probe.addresses(host)).length > 0;
	} catch (error) {
		return `The address of ${host} could not be looked up: ${messageOf(error)}`;
	}
}

async function checkMtaSts(
	probe: PublicEndpointProbe,
	expected: EndpointExpectations,
	policy: NonNullable<EndpointExpectations["mtaSts"]>,
): Promise<EndpointResult> {
	const host = `mta-sts.${expected.domain}`;
	const result = (status: EndpointStatus, detail: string): EndpointResult => ({ name: "mta-sts", host, status, detail });
	const announced = (await probe.txt(`_mta-sts.${expected.domain}`).catch(() => [])).some((value) => /^v=STSv1\b/iu.test(value));
	const exists = await published(probe, host);

	if (typeof exists === "string") {
		return result("failed", exists);
	}

	if (!exists) {
		return announced
			? result("failed", `_mta-sts is published but ${host} has no address, so other servers ignore the policy`)
			: result("unpublished", `${host} has no DNS record yet`);
	}

	const fetched = await fetchEndpoint(probe, host, expected.mailHost, "/.well-known/mta-sts.txt");

	if ("failure" in fetched) {
		return result("failed", `${fetched.failure}. Until it is fixed, other servers ignore the MTA-STS policy`);
	}

	if (!(fetched.response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/plain")) {
		return result("failed", `${host} must serve the policy as text/plain, so other servers ignore it`);
	}

	let served: ReturnType<typeof parseMtaStsPolicy>;

	try {
		served = parseMtaStsPolicy(new TextDecoder().decode(fetched.response.body));
	} catch {
		return result("failed", `${host} does not return an MTA-STS policy. Make sure it forwards to RabbitMail`);
	}

	const sameMx = [...served.mx].sort().join(" ") === [...policy.mx].sort().join(" ") || policy.mode === "none";

	if (served.mode !== policy.mode || !sameMx) {
		return result(
			"warning",
			`${host} serves mode ${served.mode}${served.mx.length ? ` for ${served.mx.join(", ")}` : ""}, but RabbitMail serves mode ${policy.mode}${policy.mx.length ? ` for ${policy.mx.join(", ")}` : ""}. A cache in front of RabbitMail may keep an old copy`,
		);
	}

	if (!announced) {
		return result("warning", `The policy is served, but the _mta-sts TXT record is missing, so other servers never look for it`);
	}

	return result("ok", `Serves mode ${served.mode} with a trusted certificate`);
}

async function checkAutoconfig(probe: PublicEndpointProbe, expected: EndpointExpectations): Promise<EndpointResult> {
	const host = `autoconfig.${expected.domain}`;
	const result = (status: EndpointStatus, detail: string): EndpointResult => ({ name: "autoconfig", host, status, detail });
	const exists = await published(probe, host);

	if (typeof exists === "string") {
		return result("failed", exists);
	}

	if (!exists) {
		return result("unpublished", `${host} has no DNS record yet`);
	}

	const fetched = await fetchEndpoint(probe, host, expected.mailHost, `/mail/config-v1.1.xml?emailaddress=postmaster%40${encodeURIComponent(expected.domain)}`);

	if ("failure" in fetched) {
		return result("failed", `${fetched.failure}. Mail apps cannot find their settings until it is fixed`);
	}

	return new TextDecoder().decode(fetched.response.body).includes("<clientConfig")
		? result("ok", "Mail apps receive their settings")
		: result("failed", `${host} does not return mail settings. Make sure it forwards to RabbitMail`);
}

async function checkOpenPgpKey(probe: PublicEndpointProbe, expected: EndpointExpectations): Promise<EndpointResult> {
	const host = `openpgpkey.${expected.domain}`;
	const result = (status: EndpointStatus, detail: string): EndpointResult => ({ name: "openpgpkey", host, status, detail });
	const exists = await published(probe, host);

	if (typeof exists === "string") {
		return result("failed", exists);
	}

	if (!exists) {
		return result("unpublished", `${host} has no DNS record yet`);
	}

	const fetched = await fetchEndpoint(probe, host, expected.mailHost, `/.well-known/openpgpkey/${encodeURIComponent(expected.domain)}/policy`);
	return "failure" in fetched
		? result("failed", `${fetched.failure}. Other mail apps cannot find the published OpenPGP keys until it is fixed`)
		: result("ok", "Published OpenPGP keys can be found");
}

async function checkAutodiscover(probe: PublicEndpointProbe, expected: EndpointExpectations): Promise<EndpointResult> {
	const host = `_autodiscover._tcp.${expected.domain}`;
	const result = (status: EndpointStatus, detail: string): EndpointResult => ({ name: "autodiscover", host, status, detail });
	let records: string[];

	try {
		records = await probe.srv(host);
	} catch (error) {
		return result("failed", `The SRV record could not be looked up: ${messageOf(error)}`);
	}

	if (records.length === 0) {
		return result("unpublished", `${host} has no SRV record yet`);
	}

	const target = records[0]!.split(" ")[3] ?? "";

	if (target.startsWith("_dc-srv.")) {
		return result(
			"warning",
			`Cloudflare replaced the target with ${target} because the name it points at is proxied. That name resolves to your server's own address, and Outlook refuses its certificate. Point the record at a name in another Cloudflare zone, or delete it`,
		);
	}

	return result("ok", `Points Outlook to ${target}`);
}

export async function checkPublicEndpoints(expected: EndpointExpectations, probe: PublicEndpointProbe): Promise<EndpointResult[]> {
	return Promise.all([
		...(expected.mtaSts ? [checkMtaSts(probe, expected, expected.mtaSts)] : []),
		...(expected.autoconfig ? [checkAutoconfig(probe, expected), checkAutodiscover(probe, expected)] : []),
		...(expected.openpgpkey ? [checkOpenPgpKey(probe, expected)] : []),
	]);
}

export function endpointProblems(check: EndpointCheck | null): number {
	return check ? check.results.filter((result) => result.status === "failed" || result.status === "warning").length : 0;
}

export interface PublicEndpointMonitorOptions {
	intervalMs?: number;
	ready?: Promise<unknown>;
	log?: (message: string) => void;
	now?: () => Date;
}

export class PublicEndpointMonitor {
	readonly #domains: { list(): Promise<HostedDomain[]> };
	readonly #store: PublicEndpointRepository;
	readonly #expectations: (domain: HostedDomain) => Promise<EndpointExpectations>;
	readonly #probe: PublicEndpointProbe;
	readonly #options: PublicEndpointMonitorOptions;
	#timer: ReturnType<typeof setInterval> | null = null;
	#running: Promise<void> | null = null;

	constructor(
		domains: { list(): Promise<HostedDomain[]> },
		store: PublicEndpointRepository,
		expectations: (domain: HostedDomain) => Promise<EndpointExpectations>,
		probe: PublicEndpointProbe,
		options: PublicEndpointMonitorOptions = {},
	) {
		this.#domains = domains;
		this.#store = store;
		this.#expectations = expectations;
		this.#probe = probe;
		this.#options = options;
	}

	async check(domain: HostedDomain): Promise<EndpointCheck> {
		const result = {
			checkedAt: (this.#options.now?.() ?? new Date()).toISOString(),
			results: await checkPublicEndpoints(await this.#expectations(domain), this.#probe),
		};
		await this.#store.save(domain.id, result);
		return result;
	}

	runOnce(): Promise<void> {
		this.#running ??= this.#runAll().finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #runAll(): Promise<void> {
		for (const domain of await this.#domains.list()) {
			if (!domain.verifiedAt) {
				continue;
			}

			try {
				const result = await this.check(domain);
				const problems = endpointProblems(result);

				if (problems > 0) {
					this.#options.log?.(`RabbitMail found ${problems} public addresses of ${domain.name} that need attention`);
				}
			} catch (error) {
				this.#options.log?.(`RabbitMail could not check the public addresses of ${domain.name}: ${messageOf(error)}`);
			}
		}
	}

	start(): void {
		if (this.#timer) {
			return;
		}

		void (this.#options.ready ?? Promise.resolve()).then(() => this.runOnce());
		this.#timer = setInterval(() => void this.runOnce(), this.#options.intervalMs ?? 6 * 60 * 60 * 1000);
		this.#timer.unref?.();
	}

	stop(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}
}
