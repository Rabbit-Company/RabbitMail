import type { SQL } from "bun";

export const WEBHOOK_EVENTS = ["delivery", "received"] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export function webhookEvents<Event extends string = WebhookEvent>(
	value: unknown,
	known: readonly Event[] = WEBHOOK_EVENTS as unknown as readonly Event[],
): Event[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > known.length || new Set(value).size !== value.length) {
		return null;
	}

	if (!value.every((event) => typeof event === "string" && (known as readonly string[]).includes(event))) {
		return null;
	}

	return known.filter((event) => value.includes(event));
}

export interface WebhookTables<Event extends string> {
	webhooks: string;
	events: string;
	owner: string;
	known: readonly Event[];
}

export const ACCOUNT_WEBHOOK_TABLES: WebhookTables<WebhookEvent> = {
	webhooks: "rabbitmail_webhooks",
	events: "rabbitmail_webhook_events",
	owner: "account_id",
	known: WEBHOOK_EVENTS,
};

export interface Webhook<Event extends string = WebhookEvent> {
	id: string;
	url: string;
	events: Event[];
	createdAt: string;
	lastAttemptAt: string | null;
	lastResult: string | null;
}

export interface WebhookTarget {
	id: string;
	url: string;
	secretEnvelope: string;
}

export interface ClaimedWebhookEvent {
	id: string;
	webhookId: string;
	accountId: string;
	url: string;
	secretEnvelope: string;
	payload: string;
	attempts: number;
}

export const MAX_WEBHOOKS = 5;
export const MAX_PENDING_WEBHOOK_EVENTS = 10_000;

export class WebhookLimitError extends Error {
	constructor() {
		super(`You can have at most ${MAX_WEBHOOKS} webhooks. Remove one first`);
		this.name = "WebhookLimitError";
	}
}

interface WebhookRow {
	id: string;
	url: string;
	events: string;
	created_at: string;
	last_attempt_at: string | null;
	last_result: string | null;
}

export class WebhookRepository<Event extends string = WebhookEvent> {
	readonly #database: SQL;
	readonly #tables: WebhookTables<Event>;

	constructor(database: SQL, tables: WebhookTables<Event> = ACCOUNT_WEBHOOK_TABLES as unknown as WebhookTables<Event>) {
		this.#database = database;
		this.#tables = tables;
	}

	get #hooks() {
		return this.#database(this.#tables.webhooks);
	}

	get #queue() {
		return this.#database(this.#tables.events);
	}

	get #owner() {
		return this.#database(this.#tables.owner);
	}

	#stored(value: string): Event[] {
		return this.#tables.known.filter((event) => value.split(",").includes(event));
	}

	async create(value: { id: string; accountId: string; url: string; secretEnvelope: string; events: Event[] }, now = new Date()): Promise<Webhook<Event>> {
		const existing = await this.#database<Array<{ amount: number | bigint | string }>>`
      SELECT COUNT(*) AS amount FROM ${this.#hooks} WHERE ${this.#owner} = ${value.accountId}
    `;

		if (Number(existing[0]?.amount ?? 0) >= MAX_WEBHOOKS) {
			throw new WebhookLimitError();
		}

		const createdAt = now.toISOString();
		await this.#database`
      INSERT INTO ${this.#hooks} (id, ${this.#owner}, url, secret_envelope, events, created_at, last_attempt_at, last_result)
      VALUES (${value.id}, ${value.accountId}, ${value.url}, ${value.secretEnvelope}, ${value.events.join(",")}, ${createdAt}, ${null}, ${null})
    `;
		return { id: value.id, url: value.url, events: value.events, createdAt, lastAttemptAt: null, lastResult: null };
	}

	async list(accountId: string): Promise<Webhook<Event>[]> {
		const rows = await this.#database<WebhookRow[]>`
      SELECT id, url, events, created_at, last_attempt_at, last_result
      FROM ${this.#hooks}
      WHERE ${this.#owner} = ${accountId}
      ORDER BY created_at ASC, id ASC
    `;
		return rows.map((row) => ({
			id: row.id,
			url: row.url,
			events: this.#stored(row.events),
			createdAt: row.created_at,
			lastAttemptAt: row.last_attempt_at,
			lastResult: row.last_result,
		}));
	}

	async delete(accountId: string, id: string): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM ${this.#hooks} WHERE ${this.#owner} = ${accountId} AND id = ${id} LIMIT 1
    `;

		if (rows.length === 0) {
			return false;
		}

		await this.#database`
      DELETE FROM ${this.#hooks} WHERE ${this.#owner} = ${accountId} AND id = ${id}
    `;
		return true;
	}

	async target(accountId: string, id: string): Promise<WebhookTarget | null> {
		const rows = await this.#database<Array<{ id: string; url: string; secret_envelope: string }>>`
      SELECT id, url, secret_envelope FROM ${this.#hooks} WHERE ${this.#owner} = ${accountId} AND id = ${id} LIMIT 1
    `;
		const row = rows[0];
		return row ? { id: row.id, url: row.url, secretEnvelope: row.secret_envelope } : null;
	}

	async targets(accountId: string, event: Event): Promise<WebhookTarget[]> {
		const rows = await this.#database<Array<{ id: string; url: string; secret_envelope: string; events: string }>>`
      SELECT id, url, secret_envelope, events FROM ${this.#hooks} WHERE ${this.#owner} = ${accountId}
    `;
		return rows.filter((row) => this.#stored(row.events).includes(event)).map((row) => ({ id: row.id, url: row.url, secretEnvelope: row.secret_envelope }));
	}

	async enqueue(webhookId: string, payload: string, now = new Date()): Promise<boolean> {
		const pending = await this.#database<Array<{ amount: number | bigint | string }>>`
      SELECT COUNT(*) AS amount FROM ${this.#queue} WHERE webhook_id = ${webhookId}
    `;

		if (Number(pending[0]?.amount ?? 0) >= MAX_PENDING_WEBHOOK_EVENTS) {
			return false;
		}

		await this.#database`
      INSERT INTO ${this.#queue} (id, webhook_id, payload, attempts, next_attempt_at, lease_until, created_at)
      VALUES (${crypto.randomUUID()}, ${webhookId}, ${payload}, 0, ${now.toISOString()}, ${null}, ${now.toISOString()})
    `;
		return true;
	}

	async claimDue(limit: number, leaseMs: number, now = new Date()): Promise<ClaimedWebhookEvent[]> {
		const current = now.toISOString();
		return this.#database.begin(async (transaction) => {
			const rows = await transaction<
				Array<{ id: string; webhook_id: string; account_id: string; url: string; secret_envelope: string; payload: string; attempts: number | bigint | string }>
			>`
        SELECT event.id, event.webhook_id, hook.${transaction(this.#tables.owner)} AS account_id, hook.url, hook.secret_envelope, event.payload, event.attempts
        FROM ${transaction(this.#tables.events)} event
        JOIN ${transaction(this.#tables.webhooks)} hook ON hook.id = event.webhook_id
        WHERE event.next_attempt_at <= ${current}
          AND (event.lease_until IS NULL OR event.lease_until <= ${current})
        ORDER BY event.next_attempt_at ASC, event.id ASC
        LIMIT ${limit}
      `;
			const leaseUntil = new Date(now.valueOf() + leaseMs).toISOString();

			for (const row of rows) {
				await transaction`
          UPDATE ${transaction(this.#tables.events)} SET lease_until = ${leaseUntil} WHERE id = ${row.id}
        `;
			}

			return rows.map((row) => ({
				id: row.id,
				webhookId: row.webhook_id,
				accountId: row.account_id,
				url: row.url,
				secretEnvelope: row.secret_envelope,
				payload: row.payload,
				attempts: Number(row.attempts),
			}));
		});
	}

	async remove(eventId: string): Promise<void> {
		await this.#database`
      DELETE FROM ${this.#queue} WHERE id = ${eventId}
    `;
	}

	async retry(eventId: string, attempts: number, nextAttemptAt: Date): Promise<void> {
		await this.#database`
      UPDATE ${this.#queue}
      SET attempts = ${attempts}, next_attempt_at = ${nextAttemptAt.toISOString()}, lease_until = ${null}
      WHERE id = ${eventId}
    `;
	}

	async recordResult(webhookId: string, result: string, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE ${this.#hooks}
      SET last_attempt_at = ${now.toISOString()}, last_result = ${result.slice(0, 500)}
      WHERE id = ${webhookId}
    `;
	}
}
