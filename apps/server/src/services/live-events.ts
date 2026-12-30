import type { NewMailNotice, NewMailNotifier } from "./push-notifier.ts";

export interface LiveEvent {
	type: "mail";
	count: number;
	slot?: string;
}

type Listener = (event: LiveEvent) => void;

export class LiveEvents implements NewMailNotifier {
	readonly #listeners = new Map<string, Set<Listener>>();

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

	async newMail(notice: NewMailNotice): Promise<void> {
		for (const listener of this.#listeners.get(notice.accountId) ?? []) {
			try {
				listener({ type: "mail", count: notice.count });
			} catch {
				continue;
			}
		}
	}
}

export class NotifierGroup implements NewMailNotifier {
	readonly #notifiers: NewMailNotifier[];

	constructor(notifiers: NewMailNotifier[]) {
		this.#notifiers = notifiers;
	}

	async newMail(notice: NewMailNotice): Promise<void> {
		const results = await Promise.allSettled(this.#notifiers.map((notifier) => notifier.newMail(notice)));
		const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");

		if (failed) {
			throw failed.reason;
		}
	}
}
