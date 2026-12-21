import { describe, expect, test } from "bun:test";
import { parseEvents } from "../src/live-updates.ts";

describe("live updates", () => {
	test("reads complete server sent events and keeps the rest", () => {
		expect(parseEvents('retry: 10000\n: connected\n\nevent: mail\ndata: {"count":1}\n\nevent: ma')).toEqual({ events: ["mail"], rest: "event: ma" });
		expect(parseEvents(": keepalive\n\n")).toEqual({ events: [], rest: "" });
		expect(parseEvents("event: mail\r\ndata: {}\r\n\r\n")).toEqual({ events: ["mail"], rest: "" });
	});
});
