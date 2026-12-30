import { LIVE_EVENTS_PATH } from "./events.ts";
import { JMAP_EVENTS_PATH } from "./jmap.ts";

const STREAMS = new Set([LIVE_EVENTS_PATH, JMAP_EVENTS_PATH]);

export function isStream(request: Request): boolean {
	return STREAMS.has(new URL(request.url).pathname);
}
