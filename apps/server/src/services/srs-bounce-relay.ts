import type { ForwardingRepository } from "../database/mail-routing-repository.ts";
import type { BounceRelay } from "../mail/local-inbound.ts";
import type { SenderRewriter } from "../mail/srs.ts";

export interface BounceRelaySender {
	relayBounce(accountId: string, recipient: string, raw: Uint8Array, now?: Date): Promise<string>;
}

export class SrsBounceRelay implements BounceRelay {
	readonly #srs: SenderRewriter;
	readonly #forwarding: ForwardingRepository;
	readonly #sender: BounceRelaySender;

	constructor(srs: SenderRewriter, forwarding: ForwardingRepository, sender: BounceRelaySender) {
		this.#srs = srs;
		this.#forwarding = forwarding;
		this.#sender = sender;
	}

	async #route(address: string): Promise<{ original: string; accountId: string } | null> {
		const original = this.#srs.reverse(address);

		if (!original) {
			return null;
		}

		const accountId = await this.#forwarding.forwarderInDomain(address.slice(address.lastIndexOf("@") + 1));
		return accountId ? { original, accountId } : null;
	}

	async accepts(address: string): Promise<boolean> {
		return (await this.#route(address)) !== null;
	}

	async relay(address: string, raw: Uint8Array): Promise<boolean> {
		const route = await this.#route(address);

		if (!route) {
			return false;
		}

		await this.#sender.relayBounce(route.accountId, route.original, raw);
		return true;
	}
}
