import type { OutboundDeliveryOptions, OutboundRecipientResult, OutboundTransport } from "@rabbitmail/smtp";

export interface EdgeRoute extends OutboundTransport {
	readonly sendThroughEdges: boolean;
}

export class EdgeRoutedTransport implements OutboundTransport {
	readonly #direct: OutboundTransport;
	readonly #edges: EdgeRoute;

	constructor(direct: OutboundTransport, edges: EdgeRoute) {
		this.#direct = direct;
		this.#edges = edges;
	}

	deliver(envelopeFrom: string, domain: string, recipients: string[], raw: Uint8Array, options?: OutboundDeliveryOptions): Promise<OutboundRecipientResult[]> {
		return this.#edges.sendThroughEdges
			? this.#edges.deliver(envelopeFrom, domain, recipients, raw, options)
			: this.#direct.deliver(envelopeFrom, domain, recipients, raw, options);
	}
}
