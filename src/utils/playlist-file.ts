/**
 * Saved playlist files: plain ASCII text in CallerBuddyRoot/playlists, one
 * CallerBuddyRoot-relative music path per line. No required extension.
 */

/** Folder under CallerBuddyRoot that holds saved playlists. Hidden in the song browser. */
export const PLAYLISTS_FOLDER = "playlists";

/** True for the playlists folder (or anything inside it) given a root-relative path. */
export function isPlaylistsFolderPath(relPath: string): boolean {
  const first = relPath.replace(/\\/g, "/").replace(/^\/+/, "").split("/")[0] ?? "";
  return first.toLowerCase() === PLAYLISTS_FOLDER;
}

/** Suggested save name: "Dance.MM-DD" for the given local date. */
export function defaultPlaylistFileName(now: Date): string {
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `Dance.${mm}-${dd}`;
}

const INVALID_NAME_CHARS = /[<>:"/\\|?*]/;

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

/**
 * Validate a user-typed playlist file name (already trimmed by the caller or not).
 * Returns an error message, or null when the name is usable. Names must be safe
 * on Windows, macOS, Android, and cloud drives.
 */
export function playlistFileNameError(rawName: string): string | null {
  const name = rawName.trim();
  if (!name) return "Enter a playlist name.";
  if (INVALID_NAME_CHARS.test(name) || hasControlChar(name)) {
    return 'A playlist name cannot contain any of these characters: < > : " / \\ | ? *';
  }
  if (/^\.+$/.test(name)) return "Enter a playlist name.";
  if (name.endsWith(".")) return "A playlist name cannot end with a period.";
  if (name.length > 120) return "That name is too long.";
  return null;
}

/** File contents for a playlist: one path per line, with a trailing newline. */
export function serializePlaylistFile(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  return paths.map((p) => p.replace(/\\/g, "/")).join("\n") + "\n";
}

/**
 * Paths from a playlist file. Accepts CRLF or LF, backslashes, blank lines,
 * and a leading "./" or "/" so hand-edited files still load.
 */
export function parsePlaylistFile(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const path = line.trim().replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "");
    if (path) paths.push(path);
  }
  return paths;
}

/** Case-insensitive name match, the way Windows and Android file systems compare. */
export function findPlaylistName(names: readonly string[], name: string): string | undefined {
  const lower = name.trim().toLowerCase();
  return names.find((n) => n.toLowerCase() === lower);
}
