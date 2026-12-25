import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

export interface BlocklistResolver {
	resolve4(host: string): Promise<string[]>;
	resolve6(host: string): Promise<string[]>;
}

export type SendingRoute = "direct" | "edges" | "relay" | "off";

export interface BlocklistSources {
	route: SendingRoute;
	relayForMailboxes: boolean;
	hosts: Array<{ host: string; source: string }>;
	domains: string[];
}

export type BlocklistState = "clear" | "listed" | "unavailable";

export interface BlocklistResult {
	list: string;
	name: string;
	state: BlocklistState;
	detail: string;
	lookupUrl: string;
}

export interface BlocklistTarget {
	kind: "address" | "domain";
	value: string;
	sources: string[];
	results: BlocklistResult[];
}

export interface BlocklistListStatus {
	id: string;
	name: string;
	kind: "address" | "domain";
	working: boolean;
	detail: string;
	lookupUrl: string;
}

export interface BlocklistReport {
	enabled: boolean;
	checking: boolean;
	checkedAt: string | null;
	route: SendingRoute;
	relayForMailboxes: boolean;
	spamhausKey: boolean;
	lists: BlocklistListStatus[];
	targets: BlocklistTarget[];
	listed: number;
	notes: string[];
}

export interface BlocklistMonitorOptions {
	enabled: boolean;
	sources: () => Promise<BlocklistSources>;
	spamhausKey?: string | null;
	resolver?: BlocklistResolver;
	intervalMs?: number;
	startDelayMs?: number;
	minimumGapMs?: number;
	maxDomains?: number;
	now?: () => Date;
	log?: (message: string) => void;
}

type Verdict = { state: "listed"; detail: string } | { state: "error"; detail: string } | null;

interface Definition {
	id: string;
	name: string;
	kind: "address" | "domain";
	zone: string;
	ipv6: boolean;
	lookupUrl: string;
	positive: string;
	negative: string;
	verdict: (codes: string[]) => Verdict;
}

const SPAMHAUS_URL = "https://check.spamhaus.org/";
const SIX_HOURS = 6 * 60 * 60 * 1000;
const LOOKUP_CONCURRENCY = 8;

function spamhausError(codes: string[]): Verdict {
	const code = codes.find((value) => value.startsWith("127.255.255."));

	if (!code) {
		return null;
	}

	if (code === "127.255.255.254") {
		return {
			state: "error",
			detail:
				"Spamhaus refuses lookups that come through a public DNS resolver. Get a free Spamhaus DQS key and set RABBITMAIL_SPAMHAUS_DQS_KEY, or give the server a DNS resolver of its own",
		};
	}

	if (code === "127.255.255.255") {
		return { state: "error", detail: "Spamhaus refused the lookup because the DNS resolver sends it too many queries" };
	}

	return { state: "error", detail: `Spamhaus refused the lookup with code ${code}, so check that RABBITMAIL_SPAMHAUS_DQS_KEY is right` };
}

function zenVerdict(codes: string[]): Verdict {
	const error = spamhausError(codes);

	if (error) {
		return error;
	}

	const reasons = new Set<string>();

	for (const code of codes) {
		const last = Number(code.split(".")[3]);

		if (!code.startsWith("127.0.0.")) {
			continue;
		}

		if (last === 2) {
			reasons.add("Listed on the Spamhaus SBL as a source of spam");
		} else if (last === 3) {
			reasons.add("Listed on the Spamhaus CSS because mail from it recently looked like spam");
		} else if (last >= 4 && last <= 7) {
			reasons.add("Listed on the Spamhaus XBL because it shows signs of malware or an open proxy");
		} else if (last === 9) {
			reasons.add("Listed on Spamhaus DROP as part of a hijacked network");
		} else if (last === 10) {
			reasons.add(
				"On the Spamhaus PBL because its provider says it should not send mail directly, which is common for home connections. Send through an edge server or a relay, or ask the provider to take it off",
			);
		} else if (last === 11) {
			reasons.add(
				"On the Spamhaus PBL as an address that should not send mail directly. If it is a real mail server, take it off yourself at check.spamhaus.org",
			);
		} else {
			reasons.add(`Listed with code ${code}`);
		}
	}

	return reasons.size > 0 ? { state: "listed", detail: [...reasons].join(". ") } : null;
}

function dblVerdict(codes: string[]): Verdict {
	const error = spamhausError(codes);

	if (error) {
		return error;
	}

	const code = codes.find((value) => value.startsWith("127.0.1."));

	if (!code) {
		return null;
	}

	return Number(code.split(".")[3]) >= 100
		? { state: "listed", detail: "Listed on the Spamhaus DBL as a domain that spammers abused, often through a hacked website or mailbox" }
		: { state: "listed", detail: "Listed on the Spamhaus DBL as a domain seen in spam" };
}

function simpleVerdict(detail: string): (codes: string[]) => Verdict {
	return (codes) => (codes.some((code) => code.startsWith("127.") && code !== "127.0.0.1") ? { state: "listed", detail } : null);
}

export function blocklistDefinitions(spamhausKey: string | null = null): Definition[] {
	const spamhaus = (zone: string) => (spamhausKey ? `${spamhausKey}.${zone}.dq.spamhaus.net` : `${zone}.spamhaus.org`);
	return [
		{
			id: "spamhaus-zen",
			name: "Spamhaus ZEN",
			kind: "address",
			zone: spamhaus("zen"),
			ipv6: true,
			lookupUrl: SPAMHAUS_URL,
			positive: "127.0.0.2",
			negative: "127.0.0.1",
			verdict: zenVerdict,
		},
		{
			id: "spamcop",
			name: "SpamCop",
			kind: "address",
			zone: "bl.spamcop.net",
			ipv6: false,
			lookupUrl: "https://www.spamcop.net/bl.shtml",
			positive: "127.0.0.2",
			negative: "127.0.0.1",
			verdict: simpleVerdict("Listed on SpamCop because people reported mail from it as spam. It comes off on its own about a day after the last report"),
		},
		{
			id: "barracuda",
			name: "Barracuda",
			kind: "address",
			zone: "b.barracudacentral.org",
			ipv6: false,
			lookupUrl: "https://www.barracudacentral.org/lookups",
			positive: "127.0.0.2",
			negative: "127.0.0.1",
			verdict: simpleVerdict("Listed on the Barracuda reputation list. Ask for removal at barracudacentral.org"),
		},
		{
			id: "mailspike",
			name: "Mailspike",
			kind: "address",
			zone: "bl.mailspike.net",
			ipv6: false,
			lookupUrl: "https://mailspike.org/",
			positive: "127.0.0.2",
			negative: "127.0.0.1",
			verdict: simpleVerdict("Listed on Mailspike for a poor sending reputation or a current spam wave"),
		},
		{
			id: "psbl",
			name: "PSBL",
			kind: "address",
			zone: "psbl.surriel.com",
			ipv6: false,
			lookupUrl: "https://psbl.org/",
			positive: "127.0.0.2",
			negative: "127.0.0.1",
			verdict: simpleVerdict("Listed on PSBL because mail from it reached spam traps. Removal at psbl.org is free"),
		},
		{
			id: "spamhaus-dbl",
			name: "Spamhaus DBL",
			kind: "domain",
			zone: spamhaus("dbl"),
			ipv6: false,
			lookupUrl: SPAMHAUS_URL,
			positive: "dbltest.com",
			negative: "invalid",
			verdict: dblVerdict,
		},
	];
}

function expandIpv6(address: string): string | null {
	const halves = address.toLowerCase().split("::");

	if (halves.length > 2) {
		return null;
	}

	const words = (part: string | undefined) => (part ? part.split(":") : []);
	const head = words(halves[0]);
	const tail = words(halves[1]);
	const tailLast = tail.at(-1) ?? head.at(-1);

	if (tailLast?.includes(".")) {
		return null;
	}

	const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;

	if (fill < 0 || (halves.length === 1 && head.length !== 8)) {
		return null;
	}

	const all = [...head, ...Array.from({ length: fill }, () => "0"), ...tail];
	return all.every((word) => /^[0-9a-f]{1,4}$/u.test(word)) ? all.map((word) => word.padStart(4, "0")).join("") : null;
}

export function reversedAddress(address: string): string | null {
	if (isIP(address) === 4) {
		return address.split(".").reverse().join(".");
	}

	if (isIP(address) === 6) {
		const hex = expandIpv6(address);
		return hex ? [...hex].reverse().join(".") : null;
	}

	return null;
}

export function publicAddress(address: string): boolean {
	if (isIP(address) === 4) {
		const [first, second] = address.split(".").map(Number) as [number, number];
		return !(
			first === 0 ||
			first === 10 ||
			first === 127 ||
			first >= 224 ||
			(first === 100 && second >= 64 && second <= 127) ||
			(first === 169 && second === 254) ||
			(first === 172 && second >= 16 && second <= 31) ||
			(first === 192 && second === 168)
		);
	}

	const hex = isIP(address) === 6 ? expandIpv6(address) : null;
	return hex !== null && /^[23]/u.test(hex) && !hex.startsWith("20010db8");
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error.code === "ENOTFOUND" || error.code === "ENODATA");
}

async function pool<T>(tasks: Array<() => Promise<T>>, size: number): Promise<T[]> {
	const results: T[] = new Array(tasks.length);
	let next = 0;
	const worker = async () => {
		while (next < tasks.length) {
			const index = next++;
			results[index] = await tasks[index]!();
		}
	};
	await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
	return results;
}

export class BlocklistMonitor {
	readonly #options: BlocklistMonitorOptions;
	readonly #resolver: BlocklistResolver;
	readonly #definitions: Definition[];
	#report: BlocklistReport;
	#running: Promise<BlocklistReport> | null = null;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#interval: ReturnType<typeof setInterval> | null = null;
	#lastStarted = 0;
	#known = new Set<string>();

	constructor(options: BlocklistMonitorOptions) {
		this.#options = options;
		this.#resolver = options.resolver ?? new Resolver({ timeout: 5000, tries: 2 });
		this.#definitions = blocklistDefinitions(options.spamhausKey ?? null);
		this.#report = {
			enabled: options.enabled,
			checking: false,
			checkedAt: null,
			route: "direct",
			relayForMailboxes: false,
			spamhausKey: Boolean(options.spamhausKey),
			lists: [],
			targets: [],
			listed: 0,
			notes: [],
		};
	}

	report(): BlocklistReport {
		return { ...this.#report, checking: this.#running !== null };
	}

	start(): void {
		if (!this.#options.enabled || this.#timer || this.#interval) {
			return;
		}

		const run = () => {
			void this.check().catch((error) => {
				console.error("Blocklist check failed", error);
			});
		};
		this.#timer = setTimeout(() => {
			this.#timer = null;
			run();
			this.#interval = setInterval(run, this.#options.intervalMs ?? SIX_HOURS);
			this.#interval.unref?.();
		}, this.#options.startDelayMs ?? 120_000);
		this.#timer.unref?.();
	}

	stop(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}

		if (this.#interval) {
			clearInterval(this.#interval);
			this.#interval = null;
		}
	}

	async checkNow(): Promise<BlocklistReport> {
		if (!this.#options.enabled) {
			return this.report();
		}

		if (this.#running) {
			return this.#running;
		}

		if (Date.now() - this.#lastStarted < (this.#options.minimumGapMs ?? 60_000)) {
			return this.report();
		}

		return this.check();
	}

	check(): Promise<BlocklistReport> {
		if (this.#running) {
			return this.#running;
		}

		this.#lastStarted = Date.now();
		this.#running = this.#check().finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #lookup(name: string): Promise<{ codes: string[] } | { failed: string }> {
		try {
			return { codes: await this.#resolver.resolve4(name) };
		} catch (error) {
			if (missing(error)) {
				return { codes: [] };
			}

			return { failed: error instanceof Error && "code" in error ? String(error.code) : "lookup failed" };
		}
	}

	async #testList(definition: Definition): Promise<BlocklistListStatus> {
		const name = (value: string) => `${definition.kind === "address" ? reversedAddress(value) : value}.${definition.zone}`;
		const status = (working: boolean, detail: string): BlocklistListStatus => ({
			id: definition.id,
			name: definition.name,
			kind: definition.kind,
			working,
			detail,
			lookupUrl: definition.lookupUrl,
		});
		const [positive, negative] = await Promise.all([this.#lookup(name(definition.positive)), this.#lookup(name(definition.negative))]);

		if ("failed" in positive || "failed" in negative) {
			return status(false, `The list could not be reached (${"failed" in positive ? positive.failed : (negative as { failed: string }).failed})`);
		}

		const positiveVerdict = definition.verdict(positive.codes);
		const negativeVerdict = definition.verdict(negative.codes);

		if (positiveVerdict?.state === "error") {
			return status(false, positiveVerdict.detail);
		}

		if (negativeVerdict?.state === "error") {
			return status(false, negativeVerdict.detail);
		}

		if (negativeVerdict?.state === "listed") {
			return status(false, "The list answers every lookup as listed, so its answers are ignored until it works again");
		}

		if (positiveVerdict?.state !== "listed") {
			return status(false, "The list did not answer its test entry, so the DNS resolver may be blocked by it");
		}

		return status(true, "Working");
	}

	async #addresses(sources: BlocklistSources, notes: string[]): Promise<Map<string, Set<string>>> {
		const addresses = new Map<string, Set<string>>();
		const add = (address: string, source: string) => {
			const set = addresses.get(address) ?? new Set<string>();
			set.add(source);
			addresses.set(address, set);
		};

		await Promise.all(
			sources.hosts.map(async ({ host, source }) => {
				if (isIP(host)) {
					if (publicAddress(host)) {
						add(host, source);
					} else {
						notes.push(`${host} (${source}) is a private address, so blocklists do not apply to it`);
					}
					return;
				}

				const found = (
					await Promise.all([this.#resolver.resolve4(host).catch(() => [] as string[]), this.#resolver.resolve6(host).catch(() => [] as string[])])
				).flat();
				const usable = found.filter(publicAddress);

				if (found.length === 0) {
					notes.push(`The address of ${host} (${source}) could not be found in DNS`);
				} else if (usable.length === 0) {
					notes.push(`${host} (${source}) has only private addresses, so blocklists do not apply to it`);
				}

				for (const address of usable) {
					add(address, source);
				}
			}),
		);

		return addresses;
	}

	async #check(): Promise<BlocklistReport> {
		const sources = await this.#options.sources();
		const notes: string[] = [];
		const lists = await Promise.all(this.#definitions.map((definition) => this.#testList(definition)));
		const working = new Map(lists.filter((list) => list.working).map((list) => [list.id, list]));
		const addresses = sources.route === "relay" || sources.route === "off" ? new Map<string, Set<string>>() : await this.#addresses(sources, notes);
		const maxDomains = this.#options.maxDomains ?? 500;
		const domains = [...new Set(sources.domains.map((domain) => domain.toLowerCase()))].sort();

		if (domains.length > maxDomains) {
			notes.push(`Only the first ${maxDomains} of ${domains.length} domains were checked`);
		}

		const targets: BlocklistTarget[] = [
			...[...addresses].map(([value, from]) => ({ kind: "address" as const, value, sources: [...from].sort(), results: [] as BlocklistResult[] })),
			...domains.slice(0, maxDomains).map((value) => ({ kind: "domain" as const, value, sources: ["Hosted domain"], results: [] as BlocklistResult[] })),
		];
		const tasks: Array<() => Promise<void>> = [];

		for (const target of targets) {
			for (const definition of this.#definitions) {
				const ipv6 = target.kind === "address" && isIP(target.value) === 6;

				if (definition.kind !== target.kind || (ipv6 && !definition.ipv6)) {
					continue;
				}

				const result: BlocklistResult = { list: definition.id, name: definition.name, state: "unavailable", detail: "", lookupUrl: definition.lookupUrl };
				target.results.push(result);
				const status = working.get(definition.id);

				if (!status) {
					result.detail = "This list could not be checked";
					continue;
				}

				tasks.push(async () => {
					const reversed = target.kind === "address" ? reversedAddress(target.value) : target.value;
					const answer = await this.#lookup(`${reversed}.${definition.zone}`);

					if ("failed" in answer) {
						result.detail = `The lookup failed (${answer.failed})`;
						return;
					}

					const verdict = definition.verdict(answer.codes);

					if (verdict?.state === "error") {
						result.detail = verdict.detail;
					} else if (verdict?.state === "listed") {
						result.state = "listed";
						result.detail = verdict.detail;
					} else {
						result.state = "clear";
						result.detail = "Not listed";
					}
				});
			}
		}

		await pool(tasks, LOOKUP_CONCURRENCY);

		const listedKeys = new Set<string>();

		for (const target of targets) {
			for (const result of target.results.filter((entry) => entry.state === "listed")) {
				const key = `${target.value} ${result.list}`;
				listedKeys.add(key);

				if (!this.#known.has(key)) {
					(this.#options.log ?? console.warn)(`Blocklist: ${target.value} is listed on ${result.name}. ${result.detail}`);
				}
			}
		}

		for (const key of this.#known) {
			if (!listedKeys.has(key)) {
				const [value, list] = key.split(" ");
				(this.#options.log ?? console.warn)(`Blocklist: ${value} is no longer listed on ${this.#definitions.find((entry) => entry.id === list)?.name ?? list}`);
			}
		}

		this.#known = listedKeys;
		this.#report = {
			enabled: this.#options.enabled,
			checking: false,
			checkedAt: (this.#options.now?.() ?? new Date()).toISOString(),
			route: sources.route,
			relayForMailboxes: sources.relayForMailboxes,
			spamhausKey: Boolean(this.#options.spamhausKey),
			lists,
			targets: targets.sort(
				(left, right) =>
					Number(right.results.some((result) => result.state === "listed")) - Number(left.results.some((result) => result.state === "listed")) ||
					Number(left.kind === "domain") - Number(right.kind === "domain") ||
					left.value.localeCompare(right.value),
			),
			listed: targets.filter((target) => target.results.some((result) => result.state === "listed")).length,
			notes: notes.sort(),
		};
		return this.report();
	}
}
