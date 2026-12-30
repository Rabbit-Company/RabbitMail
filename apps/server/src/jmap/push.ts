import type { JmapEngine } from "./core.ts";
import { CALENDARS, CONTACTS, SUBMISSION, type JmapCall, type JsonObject } from "./types.ts";

type Listener = () => void;
type AlertListener = (alert: JsonObject) => void;

export class JmapNotifier {
	readonly #listeners = new Map<string, Set<Listener>>();
	readonly #alerts = new Map<string, Set<AlertListener>>();

	connections(accountId: string): number {
		return this.#listeners.get(accountId)?.size ?? 0;
	}

	subscribe(accountId: string, listener: Listener): () => void {
		const listeners = this.#listeners.get(accountId) ?? new Set<Listener>();
		listeners.add(listener);
		this.#listeners.set(accountId, listeners);

		return () => {
			listeners.delete(listener);

			if (listeners.size === 0 && this.#listeners.get(accountId) === listeners) {
				this.#listeners.delete(accountId);
			}
		};
	}

	subscribeAlerts(accountId: string, listener: AlertListener): () => void {
		const listeners = this.#alerts.get(accountId) ?? new Set<AlertListener>();
		listeners.add(listener);
		this.#alerts.set(accountId, listeners);

		return () => {
			listeners.delete(listener);

			if (listeners.size === 0 && this.#alerts.get(accountId) === listeners) {
				this.#alerts.delete(accountId);
			}
		};
	}

	alerted(accountId: string, alert: JsonObject): void {
		for (const listener of this.#alerts.get(accountId) ?? []) {
			try {
				listener(alert);
			} catch {
				continue;
			}
		}
	}

	changed(accountId: string): void {
		for (const listener of this.#listeners.get(accountId) ?? []) {
			try {
				listener();
			} catch {
				continue;
			}
		}
	}
}

export interface PushOptions {
	types: string[] | null;
	closeAfterState: boolean;
	pingSeconds: number;
	keepaliveMs: number;
	debounceMs: number;
	stillAllowed: () => Promise<boolean>;
	signal: AbortSignal;
}

const CALENDAR_TYPES = ["Calendar", "CalendarEvent", "CalendarAlert"];
const TYPES = ["Email", "Mailbox", "Thread", "EmailDelivery", "EmailSubmission", "ContactCard", ...CALENDAR_TYPES];

export function pushTypes(value: string | null): string[] | null | undefined {
	if (value === null || value === "*" || value === "") {
		return null;
	}

	const types = value.split(",").map((type) => type.trim());
	return types.every((type) => /^[A-Za-z]{1,64}$/u.test(type)) ? types.filter((type) => TYPES.includes(type)) : undefined;
}

export function pushStream(engine: JmapEngine, notifier: JmapNotifier, call: JmapCall, options: PushOptions): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const store = engine.services.mailboxStore;
	const accountId = call.accountId;
	const wanted = (type: string) =>
		(options.types === null || options.types.includes(type)) &&
		(type !== "EmailSubmission" || engine.capabilities().includes(SUBMISSION)) &&
		(type !== "ContactCard" || engine.capabilities().includes(CONTACTS)) &&
		(!CALENDAR_TYPES.includes(type) || engine.capabilities().includes(CALENDARS));
	let close = () => undefined as void;

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			let open = true;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let checking = false;
			let again = false;
			let delivery = 0;
			const sent = new Map<string, string>();
			const send = (text: string) => {
				if (open) {
					try {
						controller.enqueue(encoder.encode(text));
					} catch {
						close();
					}
				}
			};
			const states = async (): Promise<Map<string, string>> => {
				const current = await store.states(accountId);
				return new Map([
					["Email", String(current.email)],
					["Mailbox", String(current.mailbox)],
					["Thread", String(current.thread)],
					["EmailDelivery", String(delivery)],
					["EmailSubmission", String(current.submission)],
					["ContactCard", String(current.contact)],
					["Calendar", String(current.calendar)],
					["CalendarEvent", String(current.calendarEvent)],
				]);
			};
			const check = async () => {
				if (checking) {
					again = true;
					return;
				}

				checking = true;

				try {
					do {
						again = false;
						const changed: JsonObject = {};

						for (const [type, state] of await states()) {
							if (wanted(type) && sent.get(type) !== state) {
								changed[type] = state;
								sent.set(type, state);
							}
						}

						if (Object.keys(changed).length > 0) {
							send(`event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed: { [accountId]: changed } })}\n\n`);

							if (options.closeAfterState) {
								close();
							}
						}
					} while (again && open);
				} catch {
					close();
				} finally {
					checking = false;
				}
			};
			const schedule = () => {
				if (open && timer === undefined) {
					timer = setTimeout(() => {
						timer = undefined;
						void check();
					}, options.debounceMs);
				}
			};
			const unsubscribe = notifier.subscribe(accountId, schedule);
			const unsubscribeAlerts = wanted("CalendarAlert")
				? notifier.subscribeAlerts(accountId, (alert) => send(`event: calendarAlert\ndata: ${JSON.stringify(alert)}\n\n`))
				: undefined;
			const unwatch = engine.services.liveEvents?.subscribe(accountId, () => {
				void store
					.sync(accountId, call.vault)
					.then(async (indexed) => {
						if (indexed > 0) {
							delivery = (await store.states(accountId)).email;
						}

						schedule();
					})
					.catch(() => undefined);
			});
			const keepalive = setInterval(() => {
				void options
					.stillAllowed()
					.then((allowed) => {
						if (allowed) {
							send(": keepalive\n\n");
						} else {
							close();
						}
					})
					.catch(() => close());
			}, options.keepaliveMs);
			const ping =
				options.pingSeconds > 0
					? setInterval(() => send(`event: ping\ndata: ${JSON.stringify({ interval: options.pingSeconds })}\n\n`), options.pingSeconds * 1000)
					: undefined;

			close = () => {
				if (!open) {
					return;
				}

				open = false;
				clearInterval(keepalive);
				clearInterval(ping);
				clearTimeout(timer);
				unsubscribe();
				unsubscribeAlerts?.();
				unwatch?.();

				try {
					controller.close();
				} catch {
					return;
				}
			};

			options.signal.addEventListener("abort", () => close(), { once: true });

			try {
				delivery = (await store.states(accountId)).email;

				for (const [type, state] of await states()) {
					sent.set(type, state);
				}
			} catch {
				close();
				return;
			}

			send("retry: 10000\n: connected\n\n");
		},
		cancel() {
			close();
		},
	});
}
