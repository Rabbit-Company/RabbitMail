import { request } from "node:https";
import { isIP } from "node:net";
import { resolveAllowedMailHost, type ResolvedMailHost } from "@rabbitmail/smtp";
import type { SecretCipher } from "../auth/secret-cipher.ts";
import type { Webhook, WebhookEvent, WebhookRepository } from "../database/webhook-repository.ts";
import { pinnedLookup } from "../mail/unsubscribe.ts";

export type WebhookEventType =
	"email.delivered" | "email.delivery_delayed" | "email.bounced" | "email.suppressed" | "email.complained" | "email.received" | "webhook.test";

export interface CreatedWebhook<Event extends string = WebhookEvent> extends Webhook<Event> {
	secret: string;
}

export interface WebhookPost {
	(url: URL, headers: Record<string, string>, body: string): Promise<number>;
}

export interface WebhookServiceOptions<Event extends string = WebhookEvent, Type extends string = WebhookEventType> {
	group?: (type: Type) => Event;
	allowPrivateHosts?: boolean;
	timeoutMs?: number;
	ca?: string;
	resolve?: (hostname: string) => Promise<ResolvedMailHost>;
	post?: WebhookPost;
	log?: (message: string) => void;
}

export class WebhookError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WebhookError";
	}
}

export const WEBHOOK_RETRY_DELAYS_MS = [1, 5, 30, 120, 360, 720].map((minutes) => minutes * 60_000);
const MAX_URL_LENGTH = 2048;
const MAX_RESPONSE_BYTES = 64 * 1024;
const LEASE_MS = 5 * 60_000;
const SEALED = "sealed:";

function eventGroup(type: WebhookEventType): WebhookEvent {
	return type === "email.received" ? "received" : "delivery";
}

export function webhookUrl(value: unknown): URL {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH) {
		throw new WebhookError(`The webhook address must be an https URL of at most ${MAX_URL_LENGTH} characters`);
	}

	let url: URL;

	try {
		url = new URL(value);
	} catch {
		throw new WebhookError("The webhook address is not a valid URL");
	}

	if (url.protocol !== "https:") {
		throw new WebhookError("The webhook address must start with https://");
	}

	if (url.username || url.password || url.hash) {
		throw new WebhookError("The webhook address cannot contain a user name, password or #fragment");
	}

	return url;
}

export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", Buffer.from(secret.replace(/^whsec_/u, ""), "base64"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
	return `v1,${Buffer.from(signature).toString("base64")}`;
}

export class WebhookService<Event extends string = WebhookEvent, Type extends string = WebhookEventType> {
	readonly #repository: WebhookRepository<Event>;
	readonly #cipher: SecretCipher;
	readonly #options: WebhookServiceOptions<Event, Type>;
	readonly #group: (type: Type) => Event;
	#running: Promise<number> | null = null;
	#timer: ReturnType<typeof setInterval> | null = null;

	constructor(repository: WebhookRepository<Event>, cipher: SecretCipher, options: WebhookServiceOptions<Event, Type> = {}) {
		this.#repository = repository;
		this.#cipher = cipher;
		this.#options = options;
		this.#group = options.group ?? (eventGroup as unknown as (type: Type) => Event);
	}

	async create(accountId: string, value: unknown, events: Event[] = ["delivery" as Event], now = new Date()): Promise<CreatedWebhook<Event>> {
		const url = webhookUrl(value);
		await this.#resolve(url);
		const id = crypto.randomUUID();
		const secret = `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;
		const envelope = Buffer.from(await this.#cipher.encrypt(`webhook-secret:${id}`, new TextEncoder().encode(secret))).toString("base64");
		const webhook = await this.#repository.create({ id, accountId, url: url.href, secretEnvelope: envelope, events }, now);
		return { ...webhook, secret };
	}

	list(accountId: string): Promise<Webhook<Event>[]> {
		return this.#repository.list(accountId);
	}

	delete(accountId: string, id: string): Promise<boolean> {
		return this.#repository.delete(accountId, id);
	}

	async wants(accountId: string, type: Type): Promise<boolean> {
		return (await this.#repository.targets(accountId, this.#group(type))).length > 0;
	}

	async emit(accountId: string, type: Type, data: Record<string, unknown>, now = new Date()): Promise<void> {
		const targets = await this.#repository.targets(accountId, this.#group(type));

		if (targets.length === 0) {
			return;
		}

		const payload = new TextEncoder().encode(JSON.stringify({ type, timestamp: now.toISOString(), data }));

		try {
			for (const target of targets) {
				const sealed = `${SEALED}${Buffer.from(await this.#cipher.encrypt(`webhook-event:${target.id}`, payload)).toString("base64")}`;

				if (!(await this.#repository.enqueue(target.id, sealed, now))) {
					this.#options.log?.(`Webhook ${target.id} has too many undelivered events, an event was dropped`);
				}
			}
		} finally {
			payload.fill(0);
		}

		if (this.#timer) {
			void this.runOnce().catch((error) => console.error("Webhook delivery failed", error));
		}
	}

	async #open(webhookId: string, stored: string): Promise<string> {
		if (!stored.startsWith(SEALED)) {
			return stored;
		}

		const plaintext = await this.#cipher.decrypt(`webhook-event:${webhookId}`, Buffer.from(stored.slice(SEALED.length), "base64"));

		try {
			return new TextDecoder().decode(plaintext);
		} finally {
			plaintext.fill(0);
		}
	}

	async test(accountId: string, id: string, now = new Date()): Promise<{ ok: boolean; result: string } | null> {
		const target = await this.#repository.target(accountId, id);

		if (!target) {
			return null;
		}

		const payload = JSON.stringify({ type: "webhook.test", timestamp: now.toISOString(), data: { webhookId: id } });
		const result = await this.#deliver(target.url, target.secretEnvelope, target.id, `msg_${crypto.randomUUID()}`, payload, now);
		await this.#repository.recordResult(target.id, result.result, now);
		return result;
	}

	start(intervalMs = 30_000): void {
		if (this.#timer) {
			return;
		}

		const tick = () => {
			void this.runOnce().catch((error) => console.error("Webhook delivery failed", error));
		};
		this.#timer = setInterval(tick, intervalMs);
		this.#timer.unref?.();
		tick();
	}

	stop(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}

	runOnce(now = new Date()): Promise<number> {
		if (this.#running) {
			return this.#running;
		}

		this.#running = this.#run(now).finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #run(now: Date): Promise<number> {
		const claimed = await this.#repository.claimDue(50, LEASE_MS, now);
		let delivered = 0;

		await Promise.all(
			claimed.map(async (event) => {
				let payload: string;

				try {
					payload = await this.#open(event.webhookId, event.payload);
				} catch {
					await this.#repository.remove(event.id);
					await this.#repository.recordResult(event.webhookId, "An event could not be opened and was dropped", now);
					return;
				}

				const outcome = await this.#deliver(event.url, event.secretEnvelope, event.webhookId, `msg_${event.id}`, payload, now);
				const attempts = event.attempts + 1;

				if (outcome.ok) {
					delivered += 1;
					await this.#repository.remove(event.id);
					await this.#repository.recordResult(event.webhookId, outcome.result, now);
					return;
				}

				const delay = WEBHOOK_RETRY_DELAYS_MS[event.attempts];

				if (delay === undefined) {
					await this.#repository.remove(event.id);
					await this.#repository.recordResult(event.webhookId, `Gave up after ${attempts} attempts: ${outcome.result}`, now);
					return;
				}

				await this.#repository.retry(event.id, attempts, new Date(now.valueOf() + delay));
				await this.#repository.recordResult(event.webhookId, outcome.result, now);
			}),
		);

		return delivered;
	}

	async #resolve(url: URL): Promise<ResolvedMailHost> {
		const resolve = this.#options.resolve ?? ((hostname: string) => resolveAllowedMailHost(hostname, this.#options.allowPrivateHosts === true));

		try {
			return await resolve(url.hostname.replace(/^\[(.*)\]$/u, "$1"));
		} catch {
			throw new WebhookError("The webhook address does not point to a public server");
		}
	}

	async #deliver(
		urlValue: string,
		secretEnvelope: string,
		webhookId: string,
		eventId: string,
		body: string,
		now: Date,
	): Promise<{ ok: boolean; result: string }> {
		try {
			const url = webhookUrl(urlValue);
			const secret = new TextDecoder().decode(await this.#cipher.decrypt(`webhook-secret:${webhookId}`, Buffer.from(secretEnvelope, "base64")));
			const timestamp = Math.floor(now.valueOf() / 1000);
			const headers = {
				"Content-Type": "application/json",
				"User-Agent": "RabbitMail-Webhooks",
				"webhook-id": eventId,
				"webhook-timestamp": String(timestamp),
				"webhook-signature": await signWebhook(secret, eventId, timestamp, body),
			};
			const status = await (this.#options.post ?? ((target, values, payload) => this.#post(target, values, payload)))(url, headers, body);

			if (status >= 200 && status < 300) {
				return { ok: true, result: `Delivered with status ${status}` };
			}

			return { ok: false, result: status >= 300 && status < 400 ? `Redirects are not followed, got status ${status}` : `Refused with status ${status}` };
		} catch (error) {
			return { ok: false, result: error instanceof WebhookError ? error.message : "The webhook address could not be reached" };
		}
	}

	async #post(url: URL, headers: Record<string, string>, body: string): Promise<number> {
		const resolved = await this.#resolve(url);
		return new Promise<number>((resolve, reject) => {
			const outgoing = request(
				url,
				{
					method: "POST",
					headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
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
			outgoing.on("timeout", () => outgoing.destroy(new WebhookError("The webhook address did not answer within 10 seconds")));
			outgoing.on("error", (error) => reject(error instanceof WebhookError ? error : new WebhookError("The webhook address could not be reached")));
			outgoing.end(body);
		});
	}
}
