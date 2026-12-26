import { describe, expect, test } from "bun:test";
import { addUnread, cleanUnread, sameUnread, showBadge, unreadTotal } from "../src/app-badge.ts";

describe("app badge", () => {
	test("keeps only valid mailbox counts", () => {
		expect(cleanUnread({ "ana@example.test": 4, "bad@example.test": -1, "half@example.test": 1.5, "": 3, "text@example.test": "2" })).toEqual({
			"ana@example.test": 4,
		});
		expect(cleanUnread(null)).toEqual({});
		expect(cleanUnread([1, 2])).toEqual({});
		expect(cleanUnread({ "big@example.test": 5_000_000 })).toEqual({ "big@example.test": 999_999 });
	});

	test("adds pushed mail to the mailbox it arrived in", () => {
		const counts = addUnread({ "ana@example.test": 4 }, "ana@example.test", 2);
		expect(counts).toEqual({ "ana@example.test": 6 });
		expect(addUnread(counts, "bob@example.test", 1)).toEqual({ "ana@example.test": 6, "bob@example.test": 1 });
		expect(addUnread(counts, "ana@example.test", 0)).toBe(counts);
		expect(addUnread(counts, "", 3)).toBe(counts);
	});

	test("sums every mailbox into one badge", () => {
		expect(unreadTotal({ "ana@example.test": 260, "bob@example.test": 7 })).toBe(267);
		expect(unreadTotal({})).toBe(0);
		expect(sameUnread({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
		expect(sameUnread({ a: 1 }, { a: 1, b: 0 })).toBe(false);
	});

	test("sets the badge or clears it at zero", async () => {
		const calls: string[] = [];
		const target = {
			setAppBadge: async (count?: number) => {
				calls.push(`set ${count}`);
			},
			clearAppBadge: async () => {
				calls.push("clear");
			},
		};
		await showBadge(target, { "ana@example.test": 267 });
		await showBadge(target, { "ana@example.test": 0 });
		await showBadge({}, { "ana@example.test": 3 });
		expect(calls).toEqual(["set 267", "clear"]);
	});
});
