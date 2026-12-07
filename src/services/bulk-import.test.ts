// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import {
  analyzeBulkImportFolder,
  bulkDestNames,
  bulkLyricsMarkdown,
  parseTargetSubfolder,
} from "./bulk-import.js";

const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

describe("analyzeBulkImportFolder", () => {
  it("pairs music with same-named lyrics and lists the rest as unused", () => {
    const { rows, unused } = analyzeBulkImportFolder([
      "BS 2469 - Witch Doctor.mp3",
      "bs 2469 - witch doctor.HTML",
      "RYL 101 - Groove.mp3",
      "Receipt.pdf",
      "Other Song.html",
    ]);
    expect(rows.map((r) => [r.audioName, r.lyricsName, r.label, r.title, r.type])).toEqual([
      ["BS 2469 - Witch Doctor.mp3", "bs 2469 - witch doctor.HTML", "BS 2469", "Witch Doctor", "singing"],
      ["RYL 101 - Groove.mp3", "", "RYL 101", "Groove", "patter"],
    ]);
    expect(rows.every((r) => r.selected && !r.selectionTouched)).toBe(true);
    expect(unused).toEqual(["Other Song.html", "Receipt.pdf"]);
  });

  it("prefers .md, then .html, .htm, .txt when several lyrics files match", () => {
    const { rows, unused } = analyzeBulkImportFolder([
      "A 100 - Song.txt",
      "A 100 - Song.htm",
      "A 100 - Song.html",
      "A 100 - Song.mp3",
    ]);
    expect(rows[0]!.lyricsName).toBe("A 100 - Song.html");
    expect(unused).toEqual(["A 100 - Song.htm", "A 100 - Song.txt"]);
  });

  it("accepts m4a and wav music and ignores files without extensions", () => {
    const { rows, unused } = analyzeBulkImportFolder(["one.m4a", "two.WAV", "README"]);
    expect(rows.map((r) => r.audioName)).toEqual(["one.m4a", "two.WAV"]);
    expect(rows.map((r) => r.title)).toEqual(["one", "two"]);
    expect(unused).toEqual(["README"]);
  });
});

describe("bulkDestNames", () => {
  it("builds LABEL - Title names, keeping the music extension", () => {
    expect(
      bulkDestNames({ audioName: "x.M4A", label: "BS 1", title: "Hi", type: "singing" }),
    ).toEqual({ music: "BS 1 - Hi.m4a", lyrics: "BS 1 - Hi.md" });
    expect(
      bulkDestNames({ audioName: "x.mp3", label: "", title: "Hi", type: "patter" }),
    ).toEqual({ music: "Hi.mp3", lyrics: "" });
  });
});

describe("parseTargetSubfolder", () => {
  it("treats empty as the current folder", () => {
    expect(parseTargetSubfolder("")).toEqual([]);
    expect(parseTargetSubfolder("  ./ ")).toEqual([]);
  });

  it("splits nested paths on either slash", () => {
    expect(parseTargetSubfolder("Singing\\New/ 2026 ")).toEqual(["Singing", "New", "2026"]);
  });

  it("rejects paths that leave the current folder or have no valid name", () => {
    expect(parseTargetSubfolder("../up")).toBeNull();
    expect(parseTargetSubfolder("a/??")).toBeNull();
  });
});

describe("bulkLyricsMarkdown", () => {
  it("returns the template when there is no source lyrics file", () => {
    const md = bulkLyricsMarkdown("", null, "BS 1", "Hi");
    expect(md).toContain("# Hi");
    expect(md).toContain("_(BS 1)_");
    expect(md).toContain("## Figure");
  });

  it("converts HTML lyrics with the edited label and title", () => {
    const md = bulkLyricsMarkdown(
      "song.html",
      bytes("<html><body><p>FIGURE</p><p>Heads promenade</p></body></html>"),
      "BS 1",
      "New Title",
    );
    expect(md).toContain("# New Title");
    expect(md).toContain("_(BS 1)_");
    expect(md).toContain("## Figure");
    expect(md).toContain("**Heads** **promenade**");
  });

  it("restamps the header of Markdown lyrics", () => {
    const md = bulkLyricsMarkdown("s.md", bytes("# Old\n\n_(X 1)_\n\n## Tag\nBow\\\n"), "BS 1", "Hi");
    expect(md.startsWith("# Hi\n\n_(BS 1)_\n\n## Tag")).toBe(true);
  });
});
