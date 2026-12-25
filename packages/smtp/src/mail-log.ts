export type MailLogValue = string | number | boolean | string[] | null | undefined;

export type MailLogListener = (event: string, fields: Readonly<Record<string, MailLogValue>>, time: Date) => void;

let sink: ((line: string) => void) | null = Bun.env.NODE_ENV === "test" ? null : (line) => console.log(line);
const listeners = new Set<MailLogListener>();

export function setMailLogSink(next: ((line: string) => void) | null): void {
	sink = next;
}

export function onMailLog(listener: MailLogListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function mailLog(event: string, fields: Record<string, MailLogValue> = {}): void {
	const time = new Date();
	sink?.(JSON.stringify({ time: time.toISOString(), event, ...fields }));

	for (const listener of listeners) {
		try {
			listener(event, fields, time);
		} catch {
			continue;
		}
	}
}
