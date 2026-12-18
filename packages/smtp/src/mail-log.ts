export type MailLogValue = string | number | boolean | string[] | null | undefined;

let sink: ((line: string) => void) | null = Bun.env.NODE_ENV === "test" ? null : (line) => console.log(line);

export function setMailLogSink(next: ((line: string) => void) | null): void {
	sink = next;
}

export function mailLog(event: string, fields: Record<string, MailLogValue> = {}): void {
	sink?.(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}
