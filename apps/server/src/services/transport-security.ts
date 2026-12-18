import type { MtaStsMode } from "@rabbitmail/smtp";

const MAX_AGE: Record<MtaStsMode, number> = { enforce: 604_800, testing: 86_400, none: 86_400 };

export function mailExchangeHosts(mailHost: string, edgeHosts: string[]): string[] {
	return edgeHosts.length > 0 ? [...edgeHosts] : [mailHost];
}

export function mtaStsPolicyText(mode: MtaStsMode, mx: string[]): string {
	return ["version: STSv1", `mode: ${mode}`, ...(mode === "none" ? [] : mx.map((host) => `mx: ${host}`)), `max_age: ${MAX_AGE[mode]}`, ""].join("\r\n");
}

export async function mtaStsPolicyId(policy: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(policy)));
	return Buffer.from(digest).toString("hex").slice(0, 20);
}

export function tlsReportUri(mailHost: string): string {
	return `https://${mailHost}/api/v1/tls-reports`;
}
