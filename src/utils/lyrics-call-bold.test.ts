import { describe, expect, it } from "vitest";
import {
  emphasizeCallsAsHtml,
  emphasizeCallsAsMarkdown,
  normalizeAllCapsLine,
} from "./lyrics-call-bold.js";

describe("emphasizeCallsAsMarkdown", () => {
  it("prefers the longest multi-word call over its parts", () => {
    expect(emphasizeCallsAsMarkdown("Right and left thru across")).toBe(
      "**Right and left thru** across",
    );
    expect(emphasizeCallsAsMarkdown("Touch 1/4 and scoot back")).toBe(
      "**Touch 1/4** and **scoot back**",
    );
  });

  it("matches '&' and '&amp;' in place of 'and'", () => {
    expect(emphasizeCallsAsMarkdown("Right & left thru")).toBe("**Right & left thru**");
    expect(emphasizeCallsAsMarkdown("Right &amp; left thru")).toBe(
      "**Right &amp; left thru**",
    );
  });

  it("does not bold calls embedded inside other words", () => {
    expect(emphasizeCallsAsMarkdown("Starting over with my menagerie")).toBe(
      "Starting over with my menagerie",
    );
  });

  it("leaves lines that already contain bold untouched", () => {
    const line = "**Heads** square thru";
    expect(emphasizeCallsAsMarkdown(line)).toBe(line);
  });

  it("is stable across repeated calls (global regex lastIndex is reset)", () => {
    const a = emphasizeCallsAsMarkdown("Heads promenade");
    const b = emphasizeCallsAsMarkdown("Heads promenade");
    expect(a).toBe(b);
    expect(a).toBe("**Heads** **promenade**");
  });
});

describe("emphasizeCallsAsHtml", () => {
  it("wraps calls in <b> and normalizes ALL CAPS first", () => {
    expect(emphasizeCallsAsHtml("SIDES FACE GRAND SQUARE")).toBe(
      "<b>Sides face</b> <b>grand square</b>",
    );
  });
});

describe("normalizeAllCapsLine", () => {
  it("returns mixed-case lines unchanged", () => {
    expect(normalizeAllCapsLine("Walk on by, I said")).toBe("Walk on by, I said");
  });

  it("lowercases caps runs, capitalizes the first letter, and keeps standalone I", () => {
    expect(normalizeAllCapsLine("- I WANT TO HOLD YOUR HAND")).toBe(
      "- I want to hold your hand",
    );
    expect(normalizeAllCapsLine("WHEN I SAY")).toBe("When I say");
  });
});
