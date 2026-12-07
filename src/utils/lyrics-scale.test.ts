import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../caller-buddy.js", () => ({ callerBuddy: { state: {} } }));

import { mergeLegacyLyricsScaleFromDisk } from "./lyrics-scale.js";
import {
  defaultSettings,
  LYRICS_FONT_SCALE_MAX,
  type Settings,
} from "../models/settings.js";

const LEGACY = "cbLyricsScale";
const FLAG = "callerbuddy.lyricsScaleLegacyMigrated";

function normalized(desktop: number, phone: number): Settings {
  return { ...defaultSettings(), lyricsFontScaleDesktop: desktop, lyricsFontScalePhone: phone };
}

describe("mergeLegacyLyricsScaleFromDisk", () => {
  beforeEach(() => localStorage.clear());

  it("applies the legacy single scale to both fields when the file predates them", () => {
    localStorage.setItem(LEGACY, "1.5");
    const out = mergeLegacyLyricsScaleFromDisk(normalized(1, 1), {});
    expect(out.lyricsFontScaleDesktop).toBe(1.5);
    expect(out.lyricsFontScalePhone).toBe(1.5);
    expect(localStorage.getItem(LEGACY)).toBeNull();
    expect(localStorage.getItem(FLAG)).toBe("1");
  });

  it("never overwrites a scale that is already present in the file", () => {
    localStorage.setItem(LEGACY, "1.5");
    const out = mergeLegacyLyricsScaleFromDisk(normalized(1.2, 1), {
      lyricsFontScaleDesktop: 1.2,
    });
    expect(out.lyricsFontScaleDesktop).toBe(1.2);
    expect(out.lyricsFontScalePhone).toBe(1.5);
  });

  it("is a no-op when the file already has both fields", () => {
    localStorage.setItem(LEGACY, "1.5");
    const input = normalized(1.1, 0.9);
    const out = mergeLegacyLyricsScaleFromDisk(input, {
      lyricsFontScaleDesktop: 1.1,
      lyricsFontScalePhone: 0.9,
    });
    expect(out).toBe(input);
    expect(localStorage.getItem(LEGACY)).toBe("1.5");
  });

  it("runs only once (migration flag set)", () => {
    localStorage.setItem(FLAG, "1");
    localStorage.setItem(LEGACY, "1.5");
    const input = normalized(1, 1);
    expect(mergeLegacyLyricsScaleFromDisk(input, {})).toBe(input);
  });

  it("clamps out-of-range legacy values and ignores garbage", () => {
    localStorage.setItem(LEGACY, "999");
    expect(mergeLegacyLyricsScaleFromDisk(normalized(1, 1), {}).lyricsFontScaleDesktop).toBe(
      LYRICS_FONT_SCALE_MAX,
    );

    localStorage.clear();
    localStorage.setItem(LEGACY, "not-a-number");
    const input = normalized(1, 1);
    expect(mergeLegacyLyricsScaleFromDisk(input, {})).toBe(input);
    expect(localStorage.getItem(FLAG)).toBeNull();
  });
});
