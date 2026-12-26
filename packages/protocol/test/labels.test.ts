import { describe, expect, test } from "bun:test";
import { decodeModifiedUtf7, encodeModifiedUtf7, fallbackLabel, isLabelKeyword, keywordForLabel, labelKeywords } from "../src/labels.ts";

describe("labels", () => {
	test("round trips modified UTF-7 like IMAP folder names", () => {
		expect(encodeModifiedUtf7("služba")).toBe("slu&AX4-ba");
		expect(encodeModifiedUtf7("R&D")).toBe("R&-D");
		expect(encodeModifiedUtf7("日本語")).toBe("&ZeVnLIqe-");
		for (const value of ["služba", "R&D", "日本語", "Čaj in kava", "😀 fun"]) {
			expect(decodeModifiedUtf7(encodeModifiedUtf7(value))).toBe(value);
		}
	});

	test("makes keywords the way Thunderbird names its tags", () => {
		expect(keywordForLabel("My Tag")).toBe("my_tag");
		expect(keywordForLabel("Služba")).toBe("slu&AX4-ba");
		expect(keywordForLabel("Receipts (2026)")).toBe("receipts__2026_");
		expect(keywordForLabel("$Junk")).toBeNull();
		expect(keywordForLabel("x".repeat(65))).toBeNull();
	});

	test("tells labels apart from system keywords", () => {
		expect(labelKeywords(["\\Seen", "$Forwarded", "$MDNSent", "Junk", "NonJunk", "$label2", "lisbon", "$MailFlagBit0"])).toEqual(["$label2", "lisbon"]);
		expect(isLabelKeyword("has space")).toBe(false);
	});

	test("names keywords without a saved label", () => {
		expect(fallbackLabel("$label1")).toEqual({ keyword: "$label1", name: "Important", color: "#d93f3f" });
		expect(fallbackLabel("slu&AX4-ba").name).toBe("Služba");
		expect(fallbackLabel("to_read").name).toBe("To read");
	});
});
