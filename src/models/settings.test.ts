import { describe, it, expect } from "vitest";
import {
  defaultSettings,
  defaultPlaylistEditorView,
  DEFAULT_BREAK_TIMER_MINUTES,
  DEFAULT_LYRICS_FONT_SCALE_DESKTOP,
  DEFAULT_LYRICS_FONT_SCALE_PHONE,
  DEFAULT_PLAYLIST_PANEL_HEIGHT,
  DEFAULT_PLAYLIST_PANEL_WIDTH,
  normalizePlaylistEditorView,
  normalizeSettings,
  decideWriter,
  splitSettingsPatch,
  SHARED_SETTING_KEYS,
  DEVICE_SETTING_KEYS,
  DEFAULT_WRITER_NAME,
  type Settings,
} from "./settings.js";

describe("shared vs device setting keys", () => {
  it("cover every Settings field exactly once", () => {
    const all = Object.keys(defaultSettings()).sort();
    const split = [...SHARED_SETTING_KEYS, ...DEVICE_SETTING_KEYS].sort();
    expect(split).toEqual(all);
  });

  it("splitSettingsPatch routes each key to its side", () => {
    const patch: Partial<Settings> = {
      breakTimerMinutes: 7,
      writer: "Laptop",
      playlistPaths: ["a.mp3"],
      playlistPanelWidth: 300,
    };
    expect(splitSettingsPatch(patch)).toEqual({
      shared: { breakTimerMinutes: 7, writer: "Laptop" },
      device: { playlistPaths: ["a.mp3"], playlistPanelWidth: 300 },
    });
  });

  it("splitSettingsPatch omits keys that are not in the patch", () => {
    expect(splitSettingsPatch({ patterTimerMinutes: 5 })).toEqual({
      shared: { patterTimerMinutes: 5 },
      device: {},
    });
  });
});

describe("decideWriter", () => {
  it("claims as Primary when the settings file is missing and the device is unnamed", () => {
    expect(decideWriter("missing", "", "")).toEqual({
      isWriter: true,
      claimAs: DEFAULT_WRITER_NAME,
    });
  });

  it("claims under the device's own name when no writer is recorded", () => {
    expect(decideWriter("ok", "", "Laptop")).toEqual({ isWriter: true, claimAs: "Laptop" });
  });

  it("ignores a stale writer value when the file is missing", () => {
    expect(decideWriter("missing", "Phone", "Laptop")).toEqual({
      isWriter: true,
      claimAs: "Laptop",
    });
  });

  it("is the writer when names match, without claiming", () => {
    expect(decideWriter("ok", "Laptop", " Laptop ")).toEqual({ isWriter: true, claimAs: null });
  });

  it("is read-only when another device is the writer", () => {
    expect(decideWriter("ok", "Phone", "Laptop")).toEqual({ isWriter: false, claimAs: null });
  });

  it("is read-only when the device is unnamed and a writer exists", () => {
    expect(decideWriter("ok", "Primary", "")).toEqual({ isWriter: false, claimAs: null });
  });

  it("never claims when the settings file is unreadable", () => {
    expect(decideWriter("unreadable", "", "")).toEqual({ isWriter: false, claimAs: null });
    expect(decideWriter("unreadable", "Laptop", "Laptop")).toEqual({
      isWriter: false,
      claimAs: null,
    });
  });
});

describe("defaultSettings", () => {
  it("returns correct default values", () => {
    const s = defaultSettings();
    expect(s.breakTimerMinutes).toBe(DEFAULT_BREAK_TIMER_MINUTES);
    expect(s.patterTimerMinutes).toBe(6);
    expect(s.playlistPanelWidth).toBe(DEFAULT_PLAYLIST_PANEL_WIDTH);
    expect(s.playlistPanelHeight).toBe(DEFAULT_PLAYLIST_PANEL_HEIGHT);
    expect(s.playlistPaths).toEqual([]);
    expect(s.playlistPlayedPaths).toEqual([]);
    expect(s.lyricsFontScaleDesktop).toBe(DEFAULT_LYRICS_FONT_SCALE_DESKTOP);
    expect(s.lyricsFontScalePhone).toBe(DEFAULT_LYRICS_FONT_SCALE_PHONE);
    expect(s.writer).toBe("");
    expect(s.playlistEditorView).toEqual(defaultPlaylistEditorView());
  });

  it("returns a new object each call (no shared reference)", () => {
    const a = defaultSettings();
    const b = defaultSettings();
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a.playlistEditorView).not.toBe(b.playlistEditorView);
    expect(a.playlistEditorView.sortKeys).not.toBe(b.playlistEditorView.sortKeys);
  });
});

describe("normalizeSettings", () => {
  it("defaults playlistPlayedPaths when missing", () => {
    const s = normalizeSettings({ playlistPaths: ["a.mp3"] });
    expect(s.playlistPlayedPaths).toEqual([]);
  });

  it("reads playlistPlayedPaths", () => {
    const s = normalizeSettings({
      playlistPaths: ["a.mp3", "b.mp3"],
      playlistPlayedPaths: ["a.mp3"],
    });
    expect(s.playlistPlayedPaths).toEqual(["a.mp3"]);
  });

  it("reads and trims writer, defaulting to empty", () => {
    expect(normalizeSettings({ writer: "  Laptop " }).writer).toBe("Laptop");
    expect(normalizeSettings({}).writer).toBe("");
    expect(normalizeSettings({ writer: 42 }).writer).toBe("");
  });

  it("ignores the obsolete lastBackupTime field", () => {
    const s = normalizeSettings({ lastBackupTime: 1_700_000_000_000 });
    expect("lastBackupTime" in s).toBe(false);
  });

  it("defaults playlistEditorView when missing", () => {
    const s = normalizeSettings({});
    expect(s.playlistEditorView).toEqual(defaultPlaylistEditorView());
  });

  it("reads playlistEditorView", () => {
    const s = normalizeSettings({
      playlistEditorView: {
        filterText: "hello",
        rankFilterInput: "80",
        rankCompareGte: false,
        sortKeys: [{ field: "title", dir: "desc" }],
      },
    });
    expect(s.playlistEditorView).toEqual({
      filterText: "hello",
      rankFilterInput: "80",
      rankCompareGte: false,
      sortKeys: [{ field: "title", dir: "desc" }],
    });
  });
});

describe("normalizePlaylistEditorView", () => {
  it("drops invalid sort keys and falls back when empty", () => {
    expect(
      normalizePlaylistEditorView({
        filterText: "x",
        sortKeys: [{ field: "nope", dir: "asc" }, { field: "rank", dir: "up" }],
      }).sortKeys,
    ).toEqual(defaultPlaylistEditorView().sortKeys);
  });
});
