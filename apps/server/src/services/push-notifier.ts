import { addressParser, decodeWords } from "postal-mime";
import type { PushSubscription } from "../database/push-repository.ts";
import { splitMessage } from "../mail/headers.ts";
import type { PushOutcome, PushSender } from "./web-push.ts";

export interface MailPreview {
	from: string;
	subject: string;
}

export interface NewMailNotice {
	accountId: string;
	mailbox: string;
	count: number;
	source?: string;
	preview?: MailPreview;
	reason?: "snooze" | "follow-up";
	deliverTo?: string;
}

export interface NewMailNotifier {
	newMail(notice: NewMailNotice): Promise<void>;
}

export interface PushNotifierOptions {
	subscriptions: {
		forAccount(accountId: string): Promise<PushSubscription[]>;
		removeById(id: string): Promise<void>;
	};
	sender: PushSender;
	previewAllowed: (accountId: string) => Promise<boolean>;
}

const PUSH_TTL_SECONDS = 24 * 60 * 60;

function clip(value: string, length: number): string {
	const clean = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
	return clean.slice(0, length);
}

export function mailPreview(raw: Uint8Array): MailPreview | undefined {
	const parsed = splitMessage(raw);

	if (!parsed) {
		return undefined;
	}

	const header = (name: string) => parsed.headers.find((item) => item.name === name)?.value ?? "";
	const decode = (value: string) => {
		try {
			return decodeWords(Buffer.from(value, "latin1").toString("utf8"));
		} catch {
			return value;
		}
	};
	const sender = addressParser(decode(header("from")))[0];
	const from = sender ? sender.name || ("address" in sender ? (sender.address ?? "") : "") : "";
	return { from: clip(from, 100), subject: clip(decode(header("subject")), 150) };
}

async function topic(accountId: string): Promise<string> {
	return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accountId)))
		.toString("base64url")
		.slice(0, 32);
}

export class PushNotifier implements NewMailNotifier {
	readonly #options: PushNotifierOptions;

	constructor(options: PushNotifierOptions) {
		this.#options = options;
	}

	async newMail(notice: NewMailNotice): Promise<void> {
		if (notice.count < 1) {
			return;
		}

		const recipient = notice.deliverTo ?? notice.accountId;
		const subscriptions = await this.#options.subscriptions.forAccount(recipient);

		if (subscriptions.length === 0) {
			return;
		}

		const preview =
			notice.preview && subscriptions.some((item) => item.preview) && (await this.#options.previewAllowed(recipient)) ? notice.preview : undefined;
		const pushTopic = await topic(notice.accountId);

		await Promise.all(
			subscriptions.map((subscription) =>
				this.#deliver(
					subscription,
					{
						type: "mail",
						mailbox: notice.mailbox,
						count: notice.count,
						...(notice.source && { source: clip(notice.source, 100) }),
						...(notice.reason && { reason: notice.reason }),
						...(preview && subscription.preview && preview),
					},
					pushTopic,
				),
			),
		);
	}

	async test(accountId: string, mailbox: string, endpoint: string): Promise<PushOutcome | null> {
		const subscription = (await this.#options.subscriptions.forAccount(accountId)).find((item) => item.endpoint === endpoint);
		return subscription ? this.#deliver(subscription, { type: "test", mailbox }, await topic(accountId)) : null;
	}

	async #deliver(subscription: PushSubscription, payload: Record<string, unknown>, pushTopic: string): Promise<PushOutcome> {
		const outcome = await this.#options.sender
			.send(subscription, payload, { topic: pushTopic, urgency: "high", ttlSeconds: PUSH_TTL_SECONDS })
			.catch((): PushOutcome => "failed");

		if (outcome === "gone") {
			await this.#options.subscriptions.removeById(subscription.id).catch(() => undefined);
		}

		return outcome;
	}
}
