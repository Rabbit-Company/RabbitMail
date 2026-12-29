import type { Middleware } from "@rabbit-company/web";
import { IP_EXTRACTION_PRESETS, ipExtract } from "@rabbit-company/web-middleware/ip-extract";
import type { HttpsSettings, ProxyPreset } from "../config.ts";

const OWN_ADDRESSES: readonly ProxyPreset[] = ["cloudflare", "gcp"];
const overHttps = new WeakSet<Request>();

export function markHttps(request: Request): void {
	overHttps.add(request);
}

export function arrivedOverHttps(request: Request): boolean {
	return overHttps.has(request);
}

function trusting(preset: ProxyPreset | null, addresses: string[]): Middleware {
	if (addresses.length > 0) {
		return ipExtract(
			preset
				? { ...IP_EXTRACTION_PRESETS[preset], trustedProxies: addresses }
				: { trustProxy: true, trustedProxies: addresses, trustedHeaders: ["x-forwarded-for"] },
		);
	}

	return ipExtract(preset && OWN_ADDRESSES.includes(preset) ? preset : "direct");
}

export function clientAddress(config: {
	trustedProxies?: string[];
	proxyPreset?: ProxyPreset | null;
	https?: Pick<HttpsSettings, "trustedProxies"> | undefined;
}): Middleware {
	const preset = config.proxyPreset ?? null;
	const plain = trusting(preset, config.trustedProxies ?? []);
	const secure = trusting(preset, config.https?.trustedProxies ?? []);

	return (context, next) => (arrivedOverHttps(context.req) ? secure(context, next) : plain(context, next));
}
