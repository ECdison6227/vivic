import { describe, expect, it } from "vitest";
import { calendarFile } from "./actionApi";

describe("action calendar download", () => {
  it("encodes UTC dates, escapes property separators and folds UTF-8 lines", () => {
    const start = Date.parse("2026-11-19T09:00:00+08:00");
    const title = "报名会议，".repeat(12);
    const content = calendarFile("action-1", { title, start, end: start + 3600_000, location: "A,B;C\\D", notes: "第一行\r\nDTSTART:injected" }, start - 1000);
    const properties = content.replace(/\r\n /g, "").split("\r\n");
    expect(properties).toContain("UID:action-1@vivic");
    expect(properties).toContain("DTSTAMP:20261119T005959Z");
    expect(properties).toContain("DTSTART:20261119T010000Z");
    expect(properties).toContain("DTEND:20261119T020000Z");
    expect(properties).toContain("SUMMARY:" + title);
    expect(properties).toContain("LOCATION:A\\,B\\;C\\\\D");
    expect(properties).toContain("DESCRIPTION:第一行\\nDTSTART:injected");
    expect(content.split("\r\n").every(line => new TextEncoder().encode(line).length <= 75)).toBe(true);
  });
});
