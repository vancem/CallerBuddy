import { describe, expect, it } from "vitest";
import {
  defaultPlaylistFileName,
  findPlaylistName,
  isPlaylistsFolderPath,
  parsePlaylistFile,
  playlistFileNameError,
  serializePlaylistFile,
} from "./playlist-file.js";

describe("defaultPlaylistFileName", () => {
  it("uses a zero-padded month and day", () => {
    expect(defaultPlaylistFileName(new Date(2026, 0, 5))).toBe("Dance.01-05");
    expect(defaultPlaylistFileName(new Date(2026, 11, 25))).toBe("Dance.12-25");
  });
});

describe("playlistFileNameError", () => {
  it("accepts names with or without an extension", () => {
    expect(playlistFileNameError("Dance.12-08")).toBeNull();
    expect(playlistFileNameError("Club night.txt")).toBeNull();
    expect(playlistFileNameError("  Plus workshop  ")).toBeNull();
  });

  it("rejects empty and dot-only names", () => {
    expect(playlistFileNameError("   ")).not.toBeNull();
    expect(playlistFileNameError("..")).not.toBeNull();
  });

  it("rejects path separators and characters invalid on Windows", () => {
    for (const bad of ["a/b", "a\\b", "a:b", "a?b", "a*b", 'a"b', "a<b", "a|b"]) {
      expect(playlistFileNameError(bad), bad).not.toBeNull();
    }
  });

  it("rejects a trailing period", () => {
    expect(playlistFileNameError("Dance.")).not.toBeNull();
  });
});

describe("serializePlaylistFile / parsePlaylistFile", () => {
  it("round-trips paths one per line", () => {
    const paths = ["patter/Song A.mp3", "Singing/Song B.MP3", "Root.mp3"];
    const text = serializePlaylistFile(paths);
    expect(text).toBe("patter/Song A.mp3\nSinging/Song B.MP3\nRoot.mp3\n");
    expect(parsePlaylistFile(text)).toEqual(paths);
  });

  it("writes an empty file for an empty playlist", () => {
    expect(serializePlaylistFile([])).toBe("");
    expect(parsePlaylistFile("")).toEqual([]);
  });

  it("tolerates hand-edited files", () => {
    const text = "\uFEFF./patter\\Song A.mp3\r\n\r\n  /Root.mp3  \r\n";
    expect(parsePlaylistFile(text)).toEqual(["patter/Song A.mp3", "Root.mp3"]);
  });
});

describe("isPlaylistsFolderPath", () => {
  it("matches the playlists folder and anything inside it, any case", () => {
    expect(isPlaylistsFolderPath("playlists")).toBe(true);
    expect(isPlaylistsFolderPath("Playlists/old")).toBe(true);
    expect(isPlaylistsFolderPath("patter")).toBe(false);
    expect(isPlaylistsFolderPath("patter/playlists")).toBe(false);
    expect(isPlaylistsFolderPath("")).toBe(false);
  });
});

describe("findPlaylistName", () => {
  it("matches case-insensitively and returns the stored name", () => {
    expect(findPlaylistName(["Dance.12-08", "Club"], "dance.12-08 ")).toBe("Dance.12-08");
    expect(findPlaylistName(["Club"], "Other")).toBeUndefined();
  });
});
