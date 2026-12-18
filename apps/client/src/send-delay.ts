const STORAGE_KEY = "rabbitmail.sendDelay";

export const SEND_DELAY_CHOICES = [0, 5, 10, 20, 30, 60] as const;
export const DEFAULT_SEND_DELAY = 10;

let current: number | null = null;

export function sendDelaySeconds(): number {
	if (current !== null) {
		return current;
	}

	try {
		const stored = Number(localStorage.getItem(STORAGE_KEY));
		current = localStorage.getItem(STORAGE_KEY) !== null && (SEND_DELAY_CHOICES as readonly number[]).includes(stored) ? stored : DEFAULT_SEND_DELAY;
	} catch {
		current = DEFAULT_SEND_DELAY;
	}

	return current;
}

export function setSendDelaySeconds(seconds: number): void {
	if (!(SEND_DELAY_CHOICES as readonly number[]).includes(seconds)) {
		return;
	}

	current = seconds;

	try {
		localStorage.setItem(STORAGE_KEY, String(seconds));
	} catch {
		return;
	}
}
