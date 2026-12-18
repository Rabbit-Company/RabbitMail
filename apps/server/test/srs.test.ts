import { describe, expect, test } from "bun:test";
import { LocalInbound, type BounceRelay } from "../src/mail/local-inbound.ts";
import { isSrsAddress, SenderRewriter } from "../src/mail/srs.ts";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

const now = new Date("2026-12-17T12:00:00Z");
const day = 24 * 60 * 60 * 1000;

describe("sender rewriting", () => {
	const srs = new SenderRewriter(new Uint8Array(32).fill(1));

	test("rewrites a sender and reads it back for three weeks", () => {
		const address = srs.forward("Friend.Name+tag@Outside.Example", "forward.example", now)!;

		expect(address).toMatch(/^SRS0=[a-z2-7]{6}=[a-z2-7]{2}=outside\.example=Friend\.Name\+tag@forward\.example$/u);
		expect(isSrsAddress(address)).toBe(true);
		expect(srs.reverse(address, now)).toBe("Friend.Name+tag@outside.example");
		expect(srs.reverse(address.toLowerCase(), now)).toBe("friend.name+tag@outside.example");
		expect(srs.reverse(address, new Date(now.valueOf() + 21 * day))).toBe("Friend.Name+tag@outside.example");
		expect(srs.reverse(address, new Date(now.valueOf() + 22 * day))).toBeNull();
	});

	test("refuses forged, foreign and malformed addresses", () => {
		const address = srs.forward("friend@outside.example", "forward.example", now)!;
		const other = new SenderRewriter(new Uint8Array(32).fill(2));

		expect(srs.reverse(address.replace("=outside.example=", "=victim.example="), now)).toBeNull();
		expect(other.reverse(address, now)).toBeNull();
		expect(srs.reverse("SRS0=abc@forward.example", now)).toBeNull();
		expect(srs.reverse("friend@forward.example", now)).toBeNull();
		expect(isSrsAddress("friend@forward.example")).toBe(false);
		expect(srs.forward(`${"a".repeat(60)}@outside.example`, "forward.example", now)).toBeNull();
	});

	test("chains through a second forwarder and back", () => {
		const first = new SenderRewriter(new Uint8Array(32).fill(5));
		const once = first.forward("friend@outside.example", "first.example", now)!;
		const twice = srs.forward(once, "second.example", now)!;
		const thrice = srs.forward(twice, "third.example", now)!;

		expect(twice).toMatch(/^SRS1=[a-z2-7]{6}=first\.example==/u);
		expect(srs.reverse(twice, now)).toBe(once);
		expect(srs.reverse(thrice, now)).toBe(once);
		expect(first.reverse(srs.reverse(twice, now)!, now)).toBe("friend@outside.example");
	});
});

class Mailbox implements InboundMailDelivery {
	envelopes: InboundEnvelope[] = [];

	async acceptsRecipient(email: string): Promise<boolean> {
		return email === "info@forward.example";
	}

	async deliver(envelope: InboundEnvelope): Promise<InboundDeliveryResult> {
		this.envelopes.push({ ...envelope });
		return { id: "stored", recipients: envelope.recipients.map((email) => ({ email, delivered: true })) };
	}
}

class Relay implements BounceRelay {
	readonly srs = new SenderRewriter(new Uint8Array(32).fill(1));
	relayed: Array<{ to: string; raw: string }> = [];

	async accepts(address: string): Promise<boolean> {
		return this.srs.reverse(address) !== null;
	}

	async relay(address: string, raw: Uint8Array): Promise<boolean> {
		this.relayed.push({ to: this.srs.reverse(address)!, raw: new TextDecoder().decode(raw) });
		return true;
	}
}

describe("bounces to rewritten senders", () => {
	const raw = new TextEncoder().encode("From: MAILER-DAEMON@remote.example\r\nSubject: Undelivered\r\n\r\nreport\r\n");
	const envelope = (sender: string, recipients: string[]): InboundEnvelope => ({ sender, recipients, remoteAddress: "203.0.113.5", helo: "mx.remote.example" });

	test("relays delivery reports and delivers the other recipients as usual", async () => {
		const mailbox = new Mailbox();
		const relay = new Relay();
		const inbound = new LocalInbound(mailbox);
		const source = inbound.withSource("edge");
		inbound.useBounceRelay(relay);
		const address = relay.srs.forward("friend@outside.example", "forward.example")!;

		expect(await source.acceptsRecipient(address)).toBe("accept");
		expect(await source.acceptsRecipient(address.replace("outside", "victim"))).toBe("reject");
		expect(await source.receive(envelope("", [address]), raw)).toMatchObject({ code: 250 });
		expect(relay.relayed).toEqual([{ to: "friend@outside.example", raw: new TextDecoder().decode(raw) }]);
		expect(mailbox.envelopes).toHaveLength(0);

		expect(await inbound.receive(envelope("", [address, "info@forward.example"]), raw)).toMatchObject({ code: 250 });
		expect(relay.relayed).toHaveLength(2);
		expect(mailbox.envelopes[0]!.recipients).toEqual(["info@forward.example"]);
	});

	test("refuses ordinary mail to a rewritten address", async () => {
		const relay = new Relay();
		const inbound = new LocalInbound(new Mailbox());
		inbound.useBounceRelay(relay);
		const address = relay.srs.forward("friend@outside.example", "forward.example")!;

		expect(await inbound.receive(envelope("spammer@bad.example", [address]), raw)).toMatchObject({ code: 550 });
		expect(relay.relayed).toHaveLength(0);
	});
});
