import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { resolveAllowedMailHost, type ResolvedMailHost } from "@rabbitmail/smtp";

export const ONE_CLICK_BODY = "List-Unsubscribe=One-Click";
const MAX_URL_LENGTH = 2048;
const MAX_RESPONSE_BYTES = 64 * 1024;

export class UnsubscribeError extends Error {}

export interface OneClickUnsubscriberOptions {
	allowPrivateHosts?: boolean;
	timeoutMs?: number;
	ca?: string;
	resolve?: (hostname: string) => Promise<ResolvedMailHost>;
}

export interface OneClickSender {
	send(url: string): Promise<void>;
}

export function oneClickUrl(value: unknown, anyPort = false): URL | null {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH) {
		return null;
	}

	let url: URL;

	try {
		url = new URL(value);
	} catch {
		return null;
	}

	if (url.protocol !== "https:" || url.username || url.password || url.hash || (url.port !== "" && !anyPort)) {
		return null;
	}

	return url;
}

export function pinnedLookup(address: string, family: number): LookupFunction {
	return ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
		if (options?.all) {
			callback(null, [{ address, family }]);
		} else {
			callback(null, address, family);
		}
	}) as LookupFunction;
}

export class OneClickUnsubscriber implements OneClickSender {
	readonly #options: OneClickUnsubscriberOptions;

	constructor(options: OneClickUnsubscriberOptions = {}) {
		this.#options = options;
	}

	async send(value: string): Promise<void> {
		const url = oneClickUrl(value, this.#options.allowPrivateHosts === true);

		if (!url) {
			throw new UnsubscribeError("Only a secure https unsubscribe address can be used");
		}

		const resolve = this.#options.resolve ?? ((hostname: string) => resolveAllowedMailHost(hostname, this.#options.allowPrivateHosts === true));
		const resolved = await resolve(url.hostname).catch(() => {
			throw new UnsubscribeError("The unsubscribe address does not point to a public server");
		});
		const status = await new Promise<number>((resolve, reject) => {
			const outgoing = request(
				url,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/x-www-form-urlencoded",
						"Content-Length": String(ONE_CLICK_BODY.length),
						"User-Agent": "RabbitMail",
					},
					lookup: pinnedLookup(resolved.address, isIP(resolved.address)),
					...(resolved.servername && { servername: resolved.servername }),
					...(this.#options.ca && { ca: this.#options.ca }),
					timeout: this.#options.timeoutMs ?? 10_000,
				},
				(response) => {
					let received = 0;
					response.on("data", (chunk: Buffer) => {
						received += chunk.length;

						if (received > MAX_RESPONSE_BYTES) {
							response.destroy();
						}
					});
					response.on("close", () => resolve(response.statusCode ?? 0));
					response.on("error", () => resolve(response.statusCode ?? 0));
				},
			);
			outgoing.on("timeout", () => outgoing.destroy(new UnsubscribeError("The sender's server did not answer in time")));
			outgoing.on("error", (error) => reject(error instanceof UnsubscribeError ? error : new UnsubscribeError("The sender's server could not be reached")));
			outgoing.end(ONE_CLICK_BODY);
		});

		if (status >= 300 && status < 400) {
			throw new UnsubscribeError("The sender's server redirected instead of confirming. Open the unsubscribe page instead.");
		}

		if (status < 200 || status >= 300) {
			throw new UnsubscribeError(`The sender's server refused the request with status ${status}`);
		}
	}
}
