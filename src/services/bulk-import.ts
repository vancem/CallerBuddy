/**
 * Bulk import heuristics: pair music files with same-named lyrics files in a
 * single folder, and derive destination names and lyrics Markdown.
 *
 * Pure logic — no I/O. Folder reading and file writing live in caller-buddy.ts.
 */

import {
  lyricsFilenameFor,
  musicFilenameFromParts,
  sanitizeFilenamePart,
} from "../models/song.js";
import { generateLyricsMarkdownTemplate } from "../utils/lyrics-markdown.js";
import { decodeHtmlBytes } from "../utils/lyrics-text-filter.js";
import { importHtmlToMarkdown, importTextToMarkdown, replaceLyricsHeader } from "./lyrics-import.js";
import { labelAndTitleFromMusicPath, sortPaths } from "./song-onboarding.js";

export type BulkSongType = "singing" | "patter";

export interface BulkImportRow {
  /** Source music filename (top level of the source folder). */
  audioName: string;
  /** Source lyrics filename with the same base name, or "" for none. */
  lyricsName: string;
  label: string;
  title: string;
  type: BulkSongType;
  /** Import checkbox. */
  selected: boolean;
  /** The user changed the checkbox, so collision checks no longer override it. */
  selectionTouched: boolean;
}

export interface BulkImportAnalysis {
  rows: BulkImportRow[];
  /** Source files that were not paired into any row. */
  unused: string[];
}

const MUSIC_EXTENSIONS = [".mp3", ".m4a", ".wav"];
/** In preference order when several lyrics files share the music's base name. */
const LYRICS_EXTENSIONS = [".md", ".html", ".htm", ".txt"];

function splitExt(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { base: name, ext: "" };
  return { base: name.substring(0, dot), ext: name.substring(dot).toLowerCase() };
}

/** Pair every music file with a same-named lyrics file, if any. */
export function analyzeBulkImportFolder(fileNames: string[]): BulkImportAnalysis {
  const sorted = sortPaths(fileNames);
  const used = new Set<string>();
  const lyricsByBase = new Map<string, string[]>();
  for (const name of sorted) {
    const { base, ext } = splitExt(name);
    if (!LYRICS_EXTENSIONS.includes(ext)) continue;
    const key = base.toLowerCase();
    lyricsByBase.set(key, [...(lyricsByBase.get(key) ?? []), name]);
  }

  const rows: BulkImportRow[] = [];
  for (const name of sorted) {
    const { base, ext } = splitExt(name);
    if (!MUSIC_EXTENSIONS.includes(ext)) continue;
    used.add(name);
    const candidates = lyricsByBase.get(base.toLowerCase()) ?? [];
    const lyricsName =
      LYRICS_EXTENSIONS.map((e) => candidates.find((c) => splitExt(c).ext === e))
        .find((c) => c !== undefined && !used.has(c)) ?? "";
    if (lyricsName) used.add(lyricsName);
    const { label, title } = labelAndTitleFromMusicPath(name);
    rows.push({
      audioName: name,
      lyricsName,
      label,
      title: title || base,
      type: lyricsName ? "singing" : "patter",
      selected: true,
      selectionTouched: false,
    });
  }

  return { rows, unused: sorted.filter((n) => !used.has(n)) };
}

/** Destination filenames for a row: "LABEL - Title.ext" (+ ".md" for singing calls). */
export function bulkDestNames(row: Pick<BulkImportRow, "audioName" | "label" | "title" | "type">): {
  music: string;
  lyrics: string;
} {
  const music = musicFilenameFromParts(row.label, row.title, splitExt(row.audioName).ext);
  return { music, lyrics: row.type === "singing" ? lyricsFilenameFor(music) : "" };
}

/**
 * Parse the target folder field into path segments under the current folder.
 * "" means the current folder. Returns null for paths that try to leave it.
 */
export function parseTargetSubfolder(raw: string): string[] | null {
  const segments: string[] = [];
  for (const part of raw.split(/[/\\]/)) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === ".") continue;
    if (trimmed === "..") return null;
    const clean = sanitizeFilenamePart(trimmed);
    if (!clean) return null;
    segments.push(clean);
  }
  return segments;
}

/**
 * Lyrics Markdown for a singing-call row. Converts the source lyrics file when
 * there is one; otherwise (patter switched to singing) returns the template.
 */
export function bulkLyricsMarkdown(
  lyricsName: string,
  bytes: ArrayBuffer | null,
  label: string,
  title: string,
): string {
  const template = generateLyricsMarkdownTemplate(title, label);
  if (!lyricsName || !bytes) return template;
  const ext = splitExt(lyricsName).ext;
  let md = "";
  if (ext === ".md") {
    md = replaceLyricsHeader(new TextDecoder().decode(bytes), label, title);
  } else if (ext === ".txt") {
    md = importTextToMarkdown(new TextDecoder().decode(bytes), label, title).markdown;
  } else {
    md = importHtmlToMarkdown(decodeHtmlBytes(bytes), label, title).markdown;
  }
  return md.trim() ? md : template;
}
