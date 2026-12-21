import { openEventStream } from "./api.ts";

export interface LiveConnection {
	stop(): void;
	resume(): void;
}

const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 60_000;

export function parseEvents(buffer: string): { events: string[]; rest: string } {
	const blocks = buffer.split(/\r?\n\r?\n/u);
	const rest = blocks.pop() ?? "";
	const events = blocks.flatMap((block) => {
		const lines = block.split(/\r?\n/u);
		const name = lines
			.find((line) => line.startsWith("event:"))
			?.slice(6)
			.trim();
		return name ? [name] : [];
	});
	return { events, rest };
}

export function connectLiveUpdates(serverUrl: string, slot: string, onMail: () => void): LiveConnection {
	let stopped = false;
	let running = false;
	let retry = FIRST_RETRY_MS;
	let controller: AbortController | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;

	const schedule = () => {
		if (stopped || timer) {
			return;
		}

		timer = setTimeout(() => {
			timer = null;
			void run();
		}, retry);
		retry = Math.min(retry * 2, LAST_RETRY_MS);
	};

	const run = async () => {
		if (stopped || running) {
			return;
		}

		running = true;
		controller = new AbortController();

		try {
			const response = await openEventStream(serverUrl, slot, controller.signal);

			if (response.status === 401 || response.status === 403) {
				stopped = true;
				return;
			}

			if (!response.ok || !response.body) {
				return;
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";

			while (!stopped) {
				const { value, done } = await reader.read();

				if (done) {
					break;
				}

				retry = FIRST_RETRY_MS;
				const parsed = parseEvents(buffer + decoder.decode(value, { stream: true }));
				buffer = parsed.rest.slice(-4096);

				if (parsed.events.includes("mail")) {
					onMail();
				}
			}
		} catch {
			return;
		} finally {
			running = false;
			controller = null;
			schedule();
		}
	};

	void run();

	return {
		stop() {
			stopped = true;
			controller?.abort();

			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
		},
		resume() {
			if (stopped || running) {
				return;
			}

			if (timer) {
				clearTimeout(timer);
				timer = null;
			}

			retry = FIRST_RETRY_MS;
			void run();
		},
	};
}
