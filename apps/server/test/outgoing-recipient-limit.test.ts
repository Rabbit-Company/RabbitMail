import { describe, expect, test } from "bun:test";
import { MAX_OUTGOING_RECIPIENTS, parseOutgoingMailMessage } from "../src/mail/types.ts";

const addresses = (count: number) => Array.from({ length: count }, (_value, index) => `person${index}@example.com`);
const message = (to: string[], cc: string[] = []) => ({ to, cc, subject: "Recipient limit", text: "Hello" });

describe("outgoing recipient limit", () => {
	test("accepts 500 recipients across To and Cc", () => {
		const parsed = parseOutgoingMailMessage(message(addresses(250), addresses(500).slice(250)));
		expect(parsed.to.length + (parsed.cc?.length ?? 0)).toBe(MAX_OUTGOING_RECIPIENTS);
	});

	test("rejects 501 recipients in one field or across fields", () => {
		expect(() => parseOutgoingMailMessage(message(addresses(501)))).toThrow("message.to must contain at most 500 recipients");
		expect(() => parseOutgoingMailMessage(message(addresses(250), addresses(501).slice(250)))).toThrow(
			"A message can contain at most 500 recipients across To, Cc and Bcc",
		);
	});
});
