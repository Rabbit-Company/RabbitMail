import { describe, expect, test } from "bun:test";
import { reorderShift, reorderTarget } from "../src/rail-reorder.ts";

describe("mailbox bar reordering", () => {
	test("finds the place under the pointer", () => {
		expect(reorderTarget(0, 0, 61, 4)).toBe(0);
		expect(reorderTarget(0, 29, 61, 4)).toBe(0);
		expect(reorderTarget(0, 31, 61, 4)).toBe(1);
		expect(reorderTarget(0, 130, 61, 4)).toBe(2);
		expect(reorderTarget(3, -500, 61, 4)).toBe(0);
		expect(reorderTarget(1, 900, 61, 4)).toBe(3);
		expect(reorderTarget(2, Number.NaN, 61, 4)).toBe(2);
		expect(reorderTarget(2, 61, 0, 4)).toBe(2);
	});

	test("moves the mailboxes in between to make room", () => {
		expect([0, 1, 2, 3].map((index) => reorderShift(index, 0, 2, 61))).toEqual([0, -61, -61, 0]);
		expect([0, 1, 2, 3].map((index) => reorderShift(index, 3, 1, 61))).toEqual([0, 61, 61, 0]);
		expect([0, 1, 2, 3].map((index) => reorderShift(index, 2, 2, 61))).toEqual([0, 0, 0, 0]);
	});
});
