import { describe, expect, test } from "bun:test";
import { previewWithoutQuote, splitQuotedText } from "../src/quotes.ts";

describe("quoted plain text", () => {
	test("hides the attribution and the quoted lines under a reply", () => {
		const result = splitQuotedText([
			"Are you sure? The attached key should be a hybrid v6 key.",
			"On Friday, December 18th, 2026 at 11:08 PM, info@burrowgate.org <info@burrowgate.org> wrote:",
			"> Hello,\n>\n> Sadly you aren't using v6 key that is post quantum.\n>\n> On Dec 18, 2026, 10:05 PM, Faisal Misle wrote:\n>\n> > I believe this is a v6 key",
		]);
		expect(result?.main).toEqual(["Are you sure? The attached key should be a hybrid v6 key."]);
		expect(result?.quoted[0]).toStartWith("On Friday, December 18th");
		expect(result?.quoted.at(-1)).toEndWith("> > I believe this is a v6 key");
	});

	test("takes in an attribution that a mail app wrapped onto two lines", () => {
		const result = splitQuotedText(["Thanks!", "On Fri, Dec 18, 2026 at 11:08 PM Dana <dana@example.com>\nwrote:", "> Can you check the hall?"]);
		expect(result?.main).toEqual(["Thanks!"]);
		expect(result?.quoted[0]).toBe("On Fri, Dec 18, 2026 at 11:08 PM Dana <dana@example.com>\nwrote:");
	});

	test("understands other languages and quotes without an attribution", () => {
		expect(splitQuotedText(["Hvala", "Dne 18. 12. 2026 je Ziga napisal:", "> Zivjo"])?.main).toEqual(["Hvala"]);
		expect(splitQuotedText(["Danke", "Am 18.12.2026 um 10:05 schrieb Lena:", "> Hallo"])?.main).toEqual(["Danke"]);
		expect(splitQuotedText(["Sure", "> earlier text"])).toEqual({ main: ["Sure"], quoted: ["> earlier text"] });
	});

	test("hides an Outlook style original message", () => {
		const result = splitQuotedText(["Works for me", "-----Original Message-----\nFrom: Dana\nSent: Friday", "Can you check the hall?"]);
		expect(result?.main).toEqual(["Works for me"]);
		expect(result?.quoted).toHaveLength(2);
	});

	test("keeps answers written between quoted lines and messages that are only a quote", () => {
		expect(splitQuotedText(["> Can you check the hall?", "Yes, it is free.", "> And the projector?", "It works."])).toBeNull();
		expect(splitQuotedText(["On Friday Dana wrote:", "> Only a quote"])).toBeNull();
		expect(splitQuotedText(["No quote here.", "Just two paragraphs."])).toBeNull();
	});

	test("cuts the quoted part out of a one line preview", () => {
		expect(previewWithoutQuote("Hello, Sadly you aren't using v6 key. Best regards, Ziga On Dec 18, 2026, 10:05 PM, Faisal Misle wrote: I believe")).toBe(
			"Hello, Sadly you aren't using v6 key. Best regards, Ziga",
		);
		expect(previewWithoutQuote("Danke Am 18.12.2026 um 10:05 schrieb Lena: Hallo")).toBe("Danke");
		expect(previewWithoutQuote("I wrote: a note about the venue")).toBe("I wrote: a note about the venue");
		expect(previewWithoutQuote("On Friday the hall is free")).toBe("On Friday the hall is free");
	});
});
