const STORAGE_KEY = "rabbitmail.wrapMessages";
const overrides = new Map<string, boolean>();
let defaultWrap = true;

try {
	defaultWrap = localStorage.getItem(STORAGE_KEY) !== "off";
} catch {
	// The default still works for this session when storage is unavailable.
}

export function defaultMessageWrap(): boolean {
	return defaultWrap;
}

export function setDefaultMessageWrap(enabled: boolean): void {
	defaultWrap = enabled;

	try {
		localStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
	} catch {
		return;
	}
}

export function messageWrapEnabled(id: string): boolean {
	return overrides.get(id) ?? defaultMessageWrap();
}

export function toggleMessageWrap(id: string): void {
	overrides.set(id, !messageWrapEnabled(id));
}
