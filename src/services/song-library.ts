/**
 * Song library: scanning folders for music/lyrics and reading/writing CallerBuddySongs.json.
 *
 * When CallerBuddyRoot is set, this module scans for music files (see
 * models/song.ts), pairs them with matching lyrics files, and builds or updates
 * the CallerBuddySongs.json catalog.
 *
 * File naming convention: "LABEL - TITLE.ext"
 * See CallerBuddySpec.md §"The Playlist Workflow" and models/song.ts.
 */

import {
  type Song,
  isMusicFile,
  isLyricsFile,
  baseName,
  createSongFromFile,
  songForPersistence,
  normalizeSongFromJson,
  maxOrderAdded,
} from "../models/song.js";
import {
  listDirectory,
  readTextFile,
  writeTextFile,
  fileExists,
  getFileLastModified,
  ReadOnlyError,
} from "./file-system-service.js";
import { log, assert } from "./logger.js";

const SONGS_JSON = "CallerBuddySongs.json";
const SONGS_JSON_BAK = "CallerBuddySongs.json.bak";
/** Refresh CallerBuddySongs.json.bak when missing or older than this. */
export const SONGS_BAK_MAX_AGE_MS = 72 * 60 * 60 * 1000;

/** Max fraction of persisted entries removable in one pass before scan is treated as suspicious. */
const MAX_ORPHAN_DROP_FRACTION = 0.5;

/** musicFile values seen missing once; removed after a second consecutive miss. */
const pendingOrphanRemovals = new Map<string, Set<string>>();

/** Reset in-memory orphan confirmation state (for tests). */
export function resetOrphanRemovalPendingForTests(): void {
  pendingOrphanRemovals.clear();
}

function folderKey(dirHandle: FileSystemDirectoryHandle): string {
  return dirHandle.name;
}

/** True when scan results are too incomplete to trust orphan removal. */
export function isSuspiciousScan(
  scannedCount: number,
  persistedCount: number,
  orphanCount: number,
): boolean {
  if (persistedCount === 0 || orphanCount === 0) return false;
  if (scannedCount === 0) return true;
  return orphanCount / persistedCount > MAX_ORPHAN_DROP_FRACTION;
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/**
 * Scan a directory for music and lyrics files and produce a Song list.
 * Filenames come verbatim from the directory listing. Lyrics are paired by
 * base name (see {@link baseName}) so ".MP3" / ".md" extension case can differ.
 *
 * Does NOT recurse into subdirectories (playlist editor handles folder
 * navigation; scanner operates on one folder at a time).
 */
export async function scanDirectory(
  dirHandle: FileSystemDirectoryHandle,
): Promise<Song[]> {
  const entries = await listDirectory(dirHandle);

  const musicFiles: string[] = [];
  const lyricsMap = new Map<string, string>(); // baseName → filename on disk

  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    if (isMusicFile(entry.name)) {
      musicFiles.push(entry.name);
    } else if (isLyricsFile(entry.name)) {
      lyricsMap.set(baseName(entry.name), entry.name);
    }
  }

  const songs: Song[] = [];
  for (const file of musicFiles) {
    const base = baseName(file);
    const lyricsFile = lyricsMap.get(base) ?? "";
    songs.push(createSongFromFile(file, lyricsFile));
  }

  log.info(`Scanned directory: found ${songs.length} songs`);
  return songs;
}

// ---------------------------------------------------------------------------
// Persistence (CallerBuddySongs.json)
// ---------------------------------------------------------------------------

/** Load CallerBuddySongs.json from the directory. Returns [] if the file doesn't exist. */
export async function loadSongsJson(
  dirHandle: FileSystemDirectoryHandle,
): Promise<Song[]> {
  const exists = await fileExists(dirHandle, SONGS_JSON);
  if (!exists) {
    log.info("No CallerBuddySongs.json found; starting fresh.");
    return [];
  }
  const text = await readTextFile(dirHandle, SONGS_JSON);
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch (err) {
    log.error("Failed to parse CallerBuddySongs.json:", err);
    throw new Error("CallerBuddySongs.json is not valid JSON");
  }
  assert(Array.isArray(data), "CallerBuddySongs.json must contain an array");
  const songs: Song[] = [];
  let skipped = 0;
  for (const raw of data) {
    const song = normalizeSongFromJson(raw);
    if (song) songs.push(song);
    else skipped++;
  }
  if (skipped > 0) {
    log.warn(`loadSongsJson: skipped ${skipped} invalid entr${skipped === 1 ? "y" : "ies"}`);
  }
  log.info(`Loaded ${songs.length} songs from CallerBuddySongs.json`);
  return songs;
}

/**
 * When CallerBuddySongs.json.bak was last written (its lastModified), or 0 when
 * it does not exist. On a cloud drive this can be when this device downloaded
 * it, which can only delay the next backup.
 */
export async function songsJsonBackupTime(
  dirHandle: FileSystemDirectoryHandle,
): Promise<number> {
  return (await getFileLastModified(dirHandle, SONGS_JSON_BAK)) ?? 0;
}

/** True when a bak refresh is due, given the .bak time (0 = never). */
export function isSongsJsonBackupDue(
  lastBackupTime: number,
  nowMs: number = Date.now(),
): boolean {
  return lastBackupTime <= 0 || nowMs - lastBackupTime >= SONGS_BAK_MAX_AGE_MS;
}

/**
 * Copy a known-good CallerBuddySongs.json into CallerBuddySongs.json.bak when
 * {@link lastBackupTime} (from {@link songsJsonBackupTime}) is unset or older
 * than {@link SONGS_BAK_MAX_AGE_MS}. Returns true when a bak write was performed.
 */
export async function maybeRefreshSongsJsonBackup(
  dirHandle: FileSystemDirectoryHandle,
  songsJsonText: string,
  lastBackupTime: number,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!isSongsJsonBackupDue(lastBackupTime, nowMs)) {
    log.info(
      `CallerBuddySongs.json.bak: skip (age ${Math.round((nowMs - lastBackupTime) / 3_600_000)}h)`,
    );
    return false;
  }
  log.info(
    `CallerBuddySongs.json.bak: writing (lastBackupTime=${lastBackupTime || "never"})`,
  );
  await writeTextFile(dirHandle, SONGS_JSON_BAK, songsJsonText);
  log.info("CallerBuddySongs.json.bak: write ok");
  return true;
}

/** Persistable JSON form of a song list (stable for equality checks). */
export function songsPersistenceJson(songs: Song[]): string {
  return JSON.stringify(songs.map(songForPersistence));
}

/** True when two song lists would write identical CallerBuddySongs.json content. */
export function persistedSongsEqual(a: Song[], b: Song[]): boolean {
  return songsPersistenceJson(a) === songsPersistenceJson(b);
}

/** Save songs array to CallerBuddySongs.json in the directory. Strips runtime-only fields. */
export async function saveSongsJson(
  dirHandle: FileSystemDirectoryHandle,
  songs: Song[],
): Promise<void> {
  const json = JSON.stringify(songs.map(songForPersistence), null, 2);
  await writeTextFile(dirHandle, SONGS_JSON, json);
  log.info(`Saved ${songs.length} songs to CallerBuddySongs.json`);
}

// ---------------------------------------------------------------------------
// Merging scanned results with persisted data
// ---------------------------------------------------------------------------

/**
 * Merge freshly scanned songs with previously persisted songs.
 *
 * Strategy:
 *  - Match by exact musicFile, else by label (e.g. after a Windows → Android move).
 *  - musicFile and lyricsFile always come from the scan (verbatim directory names).
 *  - New songs (on disk but not matched) get sequential orderAdded.
 *  - Unmatched persisted entries are handled by {@link applyConservativeOrphanCleanup}.
 */
export function mergeSongs(scanned: Song[], persisted: Song[]): Song[] {
  const persistedByFile = new Map<string, Song>();
  const persistedByLabel = new Map<string, Song>();
  for (const song of persisted) {
    persistedByFile.set(song.musicFile, song);
    if (song.label) persistedByLabel.set(song.label, song);
  }

  const merged: Song[] = [];
  let nextOrder = maxOrderAdded(persisted) + 1;

  for (const fresh of scanned) {
    const existing =
      persistedByFile.get(fresh.musicFile) ??
      (fresh.label ? persistedByLabel.get(fresh.label) : undefined);
    if (existing) {
      merged.push({
        ...existing,
        musicFile: fresh.musicFile,
        lyricsFile: fresh.lyricsFile,
      });
    } else {
      merged.push({ ...fresh, orderAdded: nextOrder });
      nextOrder += 1;
    }
  }

  return merged;
}

/**
 * Reconcile persisted entries missing from the scan with conservative cleanup:
 * verify each orphan with fileExists, skip removal on suspicious scans, and
 * require two consecutive missed scans before deleting from CallerBuddySongs.json.
 */
export async function applyConservativeOrphanCleanup(
  merged: Song[],
  scanned: Song[],
  persisted: Song[],
  dirHandle: FileSystemDirectoryHandle,
): Promise<Song[]> {
  const scannedNames = new Set(scanned.map((s) => s.musicFile));
  // Base result is scan-derived entries only; orphans are re-added only when kept.
  const result = merged.filter((s) => scannedNames.has(s.musicFile));
  const resultNames = new Set(result.map((s) => s.musicFile));
  const orphans = persisted.filter((s) => !scannedNames.has(s.musicFile));

  const recovered: Song[] = [];
  const stillMissing: Song[] = [];
  for (const song of orphans) {
    if (await fileExists(dirHandle, song.musicFile)) {
      recovered.push(song);
    } else {
      stillMissing.push(song);
    }
  }

  const key = folderKey(dirHandle);
  const pending = pendingOrphanRemovals.get(key) ?? new Set<string>();
  for (const song of scanned) {
    pending.delete(song.musicFile);
  }
  for (const song of recovered) {
    pending.delete(song.musicFile);
  }

  const suspicious = isSuspiciousScan(
    scanned.length,
    persisted.length,
    stillMissing.length,
  );

  const kept: Song[] = [...recovered];
  const removed: Song[] = [];

  if (suspicious) {
    kept.push(...stillMissing);
    if (stillMissing.length > 0) {
      log.info(
        `Skipped orphan removal for ${stillMissing.length} song(s): suspicious scan ` +
          `(scanned=${scanned.length}, persisted=${persisted.length})`,
      );
    }
  } else {
    for (const song of stillMissing) {
      if (pending.has(song.musicFile)) {
        removed.push(song);
        pending.delete(song.musicFile);
      } else {
        pending.add(song.musicFile);
        kept.push(song);
      }
    }
  }

  pendingOrphanRemovals.set(key, pending);

  if (removed.length > 0) {
    log.info(
      `Removed ${removed.length} song(s) from CallerBuddySongs.json with no audio file on disk: ` +
        removed.map((s) => s.musicFile).join(", "),
    );
  }

  const awaitingConfirm = stillMissing.filter((s) => pending.has(s.musicFile));
  if (awaitingConfirm.length > 0 && !suspicious) {
    log.info(
      `Orphan removal pending confirmation (${awaitingConfirm.length}): ` +
        awaitingConfirm.map((s) => s.musicFile).join(", "),
    );
  }

  for (const song of kept) {
    if (!resultNames.has(song.musicFile)) {
      result.push(song);
      resultNames.add(song.musicFile);
    }
  }

  return result;
}

/**
 * Full load sequence: scan the directory, load persisted CallerBuddySongs.json, merge,
 * and persist the result. Returns the merged song list.
 */
export async function loadAndMergeSongs(
  dirHandle: FileSystemDirectoryHandle,
): Promise<Song[]> {
  log.info(`loadAndMergeSongs: scanning "${dirHandle.name}"…`);
  // Run sequentially to avoid concurrent use of the same directory handle, which
  // can hang in some environments (e.g. handle.values() and getFileHandle).
  const persisted = await loadSongsJson(dirHandle);
  const scanned = await scanDirectory(dirHandle);
  log.info(
    `loadAndMergeSongs: scanned=${scanned.length}, persisted=${persisted.length}`,
  );
  const merged = mergeSongs(scanned, persisted);
  const finalSongs = await applyConservativeOrphanCleanup(
    merged,
    scanned,
    persisted,
    dirHandle,
  );
  // Persist only when merge changed something — avoids cloud-sync thrash when
  // two machines open the same folder with no real catalog changes.
  if (persistedSongsEqual(finalSongs, persisted)) {
    log.info(
      `loadAndMergeSongs: merged=${finalSongs.length}, no persistence changes; skipping save`,
    );
  } else {
    log.info(`loadAndMergeSongs: merged=${finalSongs.length}, saving CallerBuddySongs.json…`);
    try {
      await saveSongsJson(dirHandle, finalSongs);
      log.info("loadAndMergeSongs: CallerBuddySongs.json saved");
    } catch (err) {
      if (err instanceof ReadOnlyError) {
        log.info("loadAndMergeSongs: read-only device; scan results not saved");
      } else {
        log.warn("loadAndMergeSongs: could not save CallerBuddySongs.json:", err);
      }
    }
  }
  return finalSongs;
}
