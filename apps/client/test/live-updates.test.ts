import { describe, expect, test } from "bun:test";
import { parseEvents } from "../src/live-updates.ts";

describe("live updates", () => {
	test("reads complete server sent events and keeps the rest", () => {
		expect(parseEvents('retry: 10000\n: connected\n\nevent: mail\ndata: {"count":1}\n\nevent: ma')).toEqual({ events: [{ name: "mail" }], rest: "event: ma" });
		expect(parseEvents(": keepalive\n\n")).toEqual({ events: [], rest: "" });
		expect(parseEvents("event: mail\r\ndata: {}\r\n\r\n")).toEqual({ events: [{ name: "mail" }], rest: "" });
	});

	test("reads which mailbox an event is for", () => {
		expect(
			parseEvents('event: mail\ndata: {"type":"mail","count":2,"slot":"abcdefgh12"}\n\nevent: mail\ndata: {"type":"mail","count":1,"slot":""}\n\n'),
		).toEqual({
			events: [
				{ name: "mail", slot: "abcdefgh12" },
				{ name: "mail", slot: "" },
			],
			rest: "",
		});
		expect(parseEvents('event: mail\ndata: {"slot":7}\n\nevent: mail\ndata: not json\n\n').events).toEqual([{ name: "mail" }, { name: "mail" }]);
	});
});
