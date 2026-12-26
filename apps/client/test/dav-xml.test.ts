import { describe, expect, test } from "bun:test";
import { components, decodeXml, elements, escapeXml, has, hrefIn, responses, text } from "../src/dav-xml.ts";

describe("WebDAV answers", () => {
	test("reads prefixed answers and skips missing properties", () => {
		const xml = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/ana/work/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>
        <d:displayname>Work &amp; travel</d:displayname>
        <cal:supported-calendar-component-set><cal:comp name="VEVENT"/><cal:comp name="VTODO"/></cal:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop><cs:getctag/></d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/ana/tasks/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:supported-calendar-component-set><cal:comp name="VTODO"/></cal:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`;
		const list = responses(xml);
		expect(list.map((item) => item.href)).toEqual(["/dav/calendars/ana/work/", "/dav/calendars/ana/tasks/"]);
		expect(text(list[0]!.props, "displayname")).toBe("Work & travel");
		expect(has(list[0]!.props, "getctag")).toBe(false);
		expect(has(list[0]!.props, "calendar")).toBe(true);
		expect(components(list[0]!.props)).toEqual(["VEVENT", "VTODO"]);
		expect(components(list[1]!.props)).toEqual(["VTODO"]);
	});

	test("reads default namespaces, principals and CDATA data", () => {
		const xml = `<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><response><href>/principals/ana/</href><propstat><prop><current-user-principal><href>/principals/ana/</href></current-user-principal><C:calendar-home-set><href>https://dav.example.com/cal/ana/</href></C:calendar-home-set><C:calendar-data><![CDATA[BEGIN:VCALENDAR
END:VCALENDAR]]></C:calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`;
		const [own] = responses(xml);
		expect(hrefIn(own!.props, "current-user-principal")).toBe("/principals/ana/");
		expect(hrefIn(own!.props, "calendar-home-set")).toBe("https://dav.example.com/cal/ana/");
		expect(hrefIn(own!.props, "addressbook-home-set")).toBeUndefined();
		expect(text(own!.props, "calendar-data")).toBe("BEGIN:VCALENDAR\nEND:VCALENDAR");
	});

	test("decodes entities and refuses answers that are not multistatus", () => {
		expect(decodeXml("&lt;a&gt; &#x161;&#269; &quot;x&quot;")).toBe('<a> šč "x"');
		expect(escapeXml('/a&b<"c">')).toBe("/a&amp;b&lt;&quot;c&quot;&gt;");
		expect(() => responses("<html><body>Login</body></html>")).toThrow();
		expect(elements("<a:x>1</a:x><!-- <a:x>2</a:x> --><b:x/>", "x")).toEqual(["1", ""]);
		expect(has("<d:calendar-color>#fff</d:calendar-color>", "calendar")).toBe(false);
	});
});
