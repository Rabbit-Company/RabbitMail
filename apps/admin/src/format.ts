const GIB = 1024 * 1024 * 1024;

export function escapeHtml(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}

	const units = ["KiB", "MiB", "GiB", "TiB"];
	let amount = bytes / 1024;
	let unit = units[0];

	for (let index = 1; index < units.length && amount >= 1024; index += 1) {
		amount /= 1024;
		unit = units[index];
	}

	return `${amount.toFixed(amount >= 10 ? 1 : 2)} ${unit}`;
}

export function formatCount(value: number): string {
	return value.toLocaleString();
}

export function formatDate(value: string): string {
	return new Intl.DateTimeFormat(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
	}).format(new Date(value));
}

export function formatDay(value: string, style: "short" | "long" = "short"): string {
	return new Intl.DateTimeFormat(
		undefined,
		style === "short"
			? { month: "short", day: "numeric", timeZone: "UTC" }
			: { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" },
	).format(new Date(`${value}T00:00:00Z`));
}

export function bytesToGib(bytes: number): string {
	return String(Number((bytes / GIB).toFixed(3)));
}

export function gibToBytes(value: string): number {
	return Math.round(Number(value) * GIB);
}

export function percent(used: number, limit: number): number {
	return limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
}

export function usageBar(used: number, limit: number): string {
	const value = percent(used, limit);
	const level = value >= 95 ? "critical" : value >= 80 ? "warning" : "normal";

	return `<span class="usage-bar usage-${level}" role="img" aria-label="${value.toFixed(0)} percent used"><i style="width: ${value.toFixed(2)}%"></i></span>`;
}

export function optionalNumber(value: FormDataEntryValue | null): number | null {
	const text = String(value ?? "").trim();
	return text === "" ? null : Number(text);
}

export function optionalGib(value: FormDataEntryValue | null): number | null {
	const text = String(value ?? "").trim();
	return text === "" ? null : gibToBytes(text);
}
