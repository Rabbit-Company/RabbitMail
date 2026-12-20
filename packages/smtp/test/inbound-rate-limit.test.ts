import { describe, expect, test } from "bun:test";
import { InboundRateLimiter } from "../src/inbound-rate-limit.ts";

describe("inbound SMTP rate limits", () => {
	test("counts completed attempts across connections and refills over time", () => {
		let now = 0;
		const limit = new InboundRateLimiter({ messagesPerIpPerMinute: 2, messagesPerRecipientPerMinute: 10, now: () => now });
		const ip = "203.0.113.8";
		const recipients = ["info@example.com"];

		for (let index = 0; index < 2; index += 1) {
			expect(limit.check(ip, recipients)).toBeNull();
			limit.record(ip, recipients);
		}
		expect(limit.check(ip, recipients)).toBe("ip");
		expect(limit.check("203.0.113.9", recipients)).toBeNull();
		expect(limit.rejections.ip).toBe(1);

		now += 30_000;
		expect(limit.check(ip, recipients)).toBeNull();
		limit.record(ip, recipients);
		expect(limit.check(ip, recipients)).toBe("ip");
	});

	test("limits a targeted recipient across source IPs without double counting duplicates", () => {
		const limit = new InboundRateLimiter({ messagesPerIpPerMinute: 10, messagesPerRecipientPerMinute: 2 });
		const target = ["Info@Example.com", "info@example.com"];

		limit.record("203.0.113.8", target);
		expect(limit.check("203.0.113.9", target)).toBeNull();
		limit.record("203.0.113.9", target);
		expect(limit.check("203.0.113.10", target)).toBe("recipient");
		expect(limit.check("203.0.113.10", ["other@example.com"])).toBeNull();
		expect(limit.rejections.recipient).toBe(1);
	});

	test("allows individual limits to be disabled", () => {
		const limit = new InboundRateLimiter({ messagesPerIpPerMinute: 0, messagesPerRecipientPerMinute: 0 });
		for (let index = 0; index < 100; index += 1) limit.record("203.0.113.8", ["info@example.com"]);
		expect(limit.check("203.0.113.8", ["info@example.com"])).toBeNull();
	});
});
