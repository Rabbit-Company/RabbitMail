const PARAMETER = "demo";
const LOCAL_KEY = "rabbitmail.demo.local";
const SESSION_KEY = "rabbitmail.demo.session";
const SERVER_KEY = "rabbitmail.demo.server";
const CARRIED_KEYS = ["rabbitmail.theme", "rabbitmail.language", "rabbitmail.dateFormat", "rabbitmail.timeFormat"];

export const demoMode = typeof window !== "undefined" && new URLSearchParams(window.location.search).has(PARAMETER);

let leaving = false;

function realSession(): Storage | null {
	try {
		const storage = window.sessionStorage;
		storage.getItem(LOCAL_KEY);
		return storage;
	} catch {
		return null;
	}
}

function memoryStorage(backing: Storage | null, key: string, initial: Record<string, string>): Storage {
	const items = new Map<string, string>(Object.entries(initial));
	const persist = () => {
		if (leaving) {
			return;
		}

		try {
			backing?.setItem(key, JSON.stringify(Object.fromEntries(items)));
		} catch {
			return;
		}
	};
	const storage = {
		get length() {
			return items.size;
		},
		clear() {
			items.clear();
			persist();
		},
		getItem(name: string) {
			return items.get(String(name)) ?? null;
		},
		key(index: number) {
			return [...items.keys()][index] ?? null;
		},
		removeItem(name: string) {
			items.delete(String(name));
			persist();
		},
		setItem(name: string, value: string) {
			items.set(String(name), String(value));
			persist();
		},
	};
	persist();
	return storage as Storage;
}

function stored(backing: Storage | null, key: string): Record<string, string> | null {
	try {
		const value = JSON.parse(backing?.getItem(key) ?? "null") as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item === "string")
			? (value as Record<string, string>)
			: null;
	} catch {
		return null;
	}
}

function firstVisit(origin: string, people: Array<{ slot: string; email: string; accountId: string; shared?: boolean }>): Record<string, string> {
	const carried: Record<string, string> = {};

	for (const key of CARRIED_KEYS) {
		try {
			const value = window.localStorage.getItem(key);
			if (value !== null) carried[key] = value;
		} catch {
			break;
		}
	}

	return {
		...carried,
		"rabbitmail.mailboxes": JSON.stringify(
			people.map((person) => ({
				slot: person.slot,
				serverUrl: origin,
				email: person.email,
				accountId: person.accountId,
				...(person.shared && { shared: true }),
			})),
		),
		"rabbitmail.mailbox": people[0]?.slot ?? "",
	};
}

const backing = typeof window !== "undefined" ? realSession() : null;

export async function openDemoStorage(): Promise<void> {
	if (!demoMode) {
		return;
	}

	const { DEMO_ORIGIN, demoPeopleSlots } = await import("./demo-seed.ts");
	const local = memoryStorage(backing, LOCAL_KEY, stored(backing, LOCAL_KEY) ?? firstVisit(DEMO_ORIGIN, demoPeopleSlots()));
	const session = memoryStorage(backing, SESSION_KEY, stored(backing, SESSION_KEY) ?? {});
	Object.defineProperty(window, "localStorage", { configurable: true, get: () => local });
	Object.defineProperty(window, "sessionStorage", { configurable: true, get: () => session });
}

export async function openDemoServer(): Promise<void> {
	if (!demoMode) {
		return;
	}

	const { installDemoServer } = await import("./demo-server.ts");
	installDemoServer({
		read: () => backing?.getItem(SERVER_KEY) ?? null,
		write: (value) => {
			if (!leaving) backing?.setItem(SERVER_KEY, value);
		},
	});
}

function forgetDemo(): void {
	for (const key of [LOCAL_KEY, SESSION_KEY, SERVER_KEY]) {
		backing?.removeItem(key);
	}
}

export function startDemo(): void {
	forgetDemo();
	window.location.assign(`${window.location.pathname}?${PARAMETER}`);
}

export function leaveDemo(): void {
	leaving = true;
	forgetDemo();
	window.location.assign(window.location.pathname);
}
