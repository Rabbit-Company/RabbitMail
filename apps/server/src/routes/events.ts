import type { Web } from "@rabbit-company/web";
import type { LiveEvent, LiveEvents } from "../services/live-events.ts";
import { currentAccount, originAllowed, sessionToken, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface LiveEventServices {
	liveEvents: LiveEvents;
}

export interface LiveEventOptions {
	keepaliveMs?: number;
	maxConnections?: number;
}

export const LIVE_EVENTS_PATH = "/api/v1/events";
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_MAX_CONNECTIONS = 10;

export function registerLiveEventRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & LiveEventServices, options: LiveEventOptions = {}): void {
	const keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
	const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;

	app.get(LIVE_EVENTS_PATH, async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const account = await currentAccount(context, services);
		const token = sessionToken(context.req);

		if (!account || !token) {
			return context.json({ error: "Authentication required" }, 401);
		}

		if (services.liveEvents.connections(account.id) >= maxConnections) {
			return context.json({ error: "Too many open connections" }, 429);
		}

		const encoder = new TextEncoder();
		let close = () => undefined as void;

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				let open = true;
				const send = (text: string) => {
					if (open) {
						try {
							controller.enqueue(encoder.encode(text));
						} catch {
							close();
						}
					}
				};
				const unsubscribe = services.liveEvents.subscribe(account.id, (event: LiveEvent) => send(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
				const timer = setInterval(() => {
					void (async () => {
						const accountId = await services.sessions.resolve(token).catch(() => null);

						if (accountId !== account.id || !(await services.accounts.isEnabled(account.id).catch(() => false))) {
							close();
							return;
						}

						send(": keepalive\n\n");
					})();
				}, keepaliveMs);

				close = () => {
					if (!open) {
						return;
					}

					open = false;
					clearInterval(timer);
					unsubscribe();

					try {
						controller.close();
					} catch {
						return;
					}
				};

				context.req.signal.addEventListener("abort", () => close(), { once: true });
				send("retry: 10000\n: connected\n\n");
			},
			cancel() {
				close();
			},
		});

		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Accel-Buffering": "no",
			},
		});
	});
}
