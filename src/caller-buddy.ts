/**
 * CallerBuddy application singleton.
 *
 * Per coding standards: "There should be a CallerBuddy object that represents
 * the program as a whole, that gets created at start and dies when the program
 * is closed."
 *
 * This object owns all services and state. UI components import and use it for
 * all non-trivial operations. It is the single coordination point between
 * services and the UI layer.
 */

import { AppState, StateEvents, TabType } from "./services/app-state.js";
import {
  storeRootHandle,
  loadRootHandle,
  forgetStoredRootHandle,
  ensurePermission,
  readTextFile,
  readBinaryFile,
  writeTextFile,
  writeTextFileIgnoringReadOnly,
  writeBinaryFile,
  deleteFile,
  fileExists,
  getFileLastModified,
  listDirectory,
  isSameDirectory,
  moveFile,
  listDirectoriesRecursive,
  withTimeout,
  setWritesAllowed,
  assertWritesAllowed,
  ReadOnlyError,
  ACTIVATE_IO_MS,
  HANDLE_PROBE_MS,
  SAVED_FOLDER_NOTICE,
  type FolderRef,
} from "./services/file-system-service.js";
import {
  loadSongsJson,
  saveSongsJson,
  loadAndMergeSongs,
  scanDirectory,
  isSongsJsonBackupDue,
  maybeRefreshSongsJsonBackup,
  songsJsonBackupTime,
} from "./services/song-library.js";
import {
  getDeviceName,
  loadDeviceSettings,
  saveDeviceSettings,
  setDeviceName,
} from "./services/device-state.js";
import {
  installDemoSongs,
  isDirectoryEmpty,
} from "./services/demo-songs.js";
import {
  WebAudioEngine,
  type AudioEngine,
} from "./services/audio-engine.js";
import { detectBPM } from "./services/bpm-detector.js";
import {
  decideWriter,
  normalizeSettings,
  pickSettings,
  splitSettingsPatch,
  SHARED_SETTING_KEYS,
  type Settings,
  type SettingsFileStatus,
} from "./models/settings.js";
import {
  applyLyricsFontScaleFromSettings,
  mergeLegacyLyricsScaleFromDisk,
  persistLyricsScaleMirror,
} from "./utils/lyrics-scale.js";
import {
  type Song,
  nextOrderAdded,
  effectiveAudioLoopPoints,
  isMusicFile,
  lyricsFilenameFor,
  musicFilenameFromParts,
  extensionOf,
  sanitizeFilenamePart,
} from "./models/song.js";
import {
  daysSinceLastUsedMs,
  lastUsedIsoFromMs,
  nextPlayWeight,
  qualifyingPlayWallSeconds,
  shouldRefreshPlayStats,
  tempoRatioFromSong,
} from "./utils/play-history.js";
import { appendSongHistory } from "./services/song-history.js";
import { formatLocalPlayedAt } from "./utils/song-history.js";
import { log } from "./services/logger.js";
import { formatUnknownError } from "./utils/format.js";
import {
  decodePathSegment,
  normalizePlaylistRelPath,
  normalizePlaylistRelPaths,
} from "./utils/playlist-path.js";
import {
  PLAYLISTS_FOLDER,
  findPlaylistName,
  isPlaylistsFolderPath,
  parsePlaylistFile,
  playlistFileNameError,
  serializePlaylistFile,
} from "./utils/playlist-file.js";
import JSZip from "jszip";
import {
  analyzeZipForOnboarding,
  type OnboardingProposal,
} from "./services/song-onboarding.js";
import {
  analyzeBulkImportFolder,
  bulkDestNames,
  bulkLyricsMarkdown,
  parseTargetSubfolder,
  type BulkImportRow,
} from "./services/bulk-import.js";

const SETTINGS_JSON = "CallerBuddySettings.json";

/** A file in CallerBuddyRoot/playlists. `modified` is ms since epoch (0 if unknown). */
export interface SavedPlaylistInfo {
  name: string;
  modified: number;
}

export class CallerBuddy {
  readonly state = new AppState();
  readonly audio: AudioEngine = new WebAudioEngine();

  /**
   * When the song-play view is mounted, it registers an async guard invoked
   * before closing the view or switching away while lyrics have unsaved edits.
   * Returns true to proceed, false to abort (keep song play open).
   */
  private songPlayUnsavedGuard: (() => Promise<boolean>) | null = null;

  /**
   * Set when song play was opened from the playlist editor "Play now" shortcut.
   * When true, {@link finalizeSongPlayClose} also closes the Now Playing tab.
   */
  private closeNowPlayingWhenSongPlayCloses = false;

  /**
   * Directory handle used for the last successful {@link loadSongAudio}; used to
   * persist play history so we write to the same folder the audio came from
   * even if `song.dirHandle` was lost in transit (e.g. playlist references).
   */
  private lastLoadedSongDirHandle: FileSystemDirectoryHandle | null = null;

  /**
   * When true, closing the player does not update lastUsed / playWeight
   * and does not append CallerBuddyHistory.csv.
   * App-wide, not persisted across reloads.
   */
  private practiceMode = false;

  private songPlaySession: {
    accumulatedPlayingWallSec: number;
    naturalEnd: boolean;
    lastPlayingClockMs: number;
  } | null = null;

  getPracticeMode(): boolean {
    return this.practiceMode;
  }

  setPracticeMode(value: boolean): void {
    this.practiceMode = value;
  }

  /** Called when song-play mounts: fresh session for wall-clock qualification. */
  beginSongPlaySession(): void {
    this.songPlaySession = {
      accumulatedPlayingWallSec: 0,
      naturalEnd: false,
      lastPlayingClockMs: 0,
    };
  }

  /** Wall time while playing (excludes pauses); drive from audio timeupdate tick. */
  tickSongPlaySession(isPlaying: boolean): void {
    const s = this.songPlaySession;
    if (!s) return;
    const now = performance.now();
    if (isPlaying) {
      if (s.lastPlayingClockMs > 0) {
        s.accumulatedPlayingWallSec += (now - s.lastPlayingClockMs) / 1000;
      }
      s.lastPlayingClockMs = now;
    } else {
      s.lastPlayingClockMs = 0;
    }
  }

  /** Natural end of the file (not loop repeat): counts as a qualifying play. */
  markSongPlayNaturalEnd(): void {
    if (this.songPlaySession) this.songPlaySession.naturalEnd = true;
  }

  // -----------------------------------------------------------------------
  // Initialization
  // -----------------------------------------------------------------------

  /**
   * Called once at startup from main.ts.
   * Attempts to restore the previously chosen CallerBuddyRoot folder handle.
   * If found and permissions are still valid, loads songs and opens the editor.
   * Otherwise opens the welcome screen.
   */
  async init(): Promise<void> {
    log.info("CallerBuddy initializing…");

    let storedHandle: FileSystemDirectoryHandle | null = null;
    try {
      storedHandle = await withTimeout(
        loadRootHandle(),
        HANDLE_PROBE_MS,
        "loadRootHandle",
      );
    } catch (err) {
      log.warn("init: could not load stored handle:", err);
      await this.recoverFromDeadHandle("loadRootHandle");
      return;
    }

    if (!storedHandle) {
      log.info("init: no stored handle found");
      this.state.setFolderOpenNotice("");
      this.openWelcome();
      return;
    }

    log.info(`init: found stored handle "${storedHandle.name}", checking permission…`);
    let perm: PermissionState;
    try {
      // No user gesture and no permission dialog. If this does not return,
      // the handle is unusable and Reconnect would hang the same way.
      perm = await withTimeout(
        storedHandle.queryPermission({ mode: "readwrite" }),
        HANDLE_PROBE_MS,
        "queryPermission",
      );
    } catch (err) {
      log.warn("init: queryPermission failed:", err);
      await this.recoverFromDeadHandle("queryPermission");
      return;
    }

    log.info(`init: queryPermission returned "${perm}"`);
    if (perm === "granted") {
      log.info("init: permission granted, activating stored root…");
      await this.activateRoot(storedHandle);
      return;
    }
    if (perm === "prompt") {
      // Permission needs a user gesture. Keep the handle so Welcome can
      // offer Reconnect. Do not call requestPermission here.
      log.info("init: permission not granted; showing welcome.");
      this.state.setFolderOpenNotice("");
      this.state.rootHandle = storedHandle;
      this.openWelcome();
      return;
    }

    log.info("init: permission denied; dropping stored handle.");
    await this.recoverFromDeadHandle("permission denied");
  }

  private openWelcome(): void {
    log.info("opening welcome tab");
    this.state.openSingletonTab(TabType.Welcome, "Welcome", false);
  }

  /**
   * The stored handle did not answer, or permission is denied.
   * Drop it so the next launch does not touch it, and show Welcome
   * without Reconnect (Reconnect would call the same hung API).
   */
  private async recoverFromDeadHandle(reason: string): Promise<void> {
    log.warn(`saved folder unusable (${reason})`);
    this.state.rootHandle = null;
    this.state.setFolderOpenNotice(SAVED_FOLDER_NOTICE);
    await forgetStoredRootHandle();
    this.openWelcome();
  }

  // -----------------------------------------------------------------------
  // Root folder management
  // -----------------------------------------------------------------------

  /**
   * Set the CallerBuddyRoot to a new handle (from folder picker or reconnect).
   * Persists the handle, loads songs, opens the playlist editor.
   */
  async setRoot(handle: FileSystemDirectoryHandle): Promise<void> {
    // Start the IndexedDB persist immediately (don't await yet) so we
    // survive back-button / quick navigation even if the user leaves
    // while ensurePermission is showing the prompt.
    log.info("setRoot: starting IndexedDB persist…");
    const stored = storeRootHandle(handle).then(
      () => log.info("setRoot: handle stored"),
      (err) => log.warn("setRoot: could not persist handle to IndexedDB:", err),
    );

    // ensurePermission needs transient user-activation (consumed by the
    // browser's permission prompt).  Run it first — before any awaits that
    // could let other code consume the activation token.
    log.info(`setRoot: ensuring readwrite permission on "${handle.name}"…`);
    const granted = await ensurePermission(handle);
    if (!granted) {
      log.warn("setRoot: user denied readwrite permission on root folder.");
      return;
    }

    await stored;
    log.info("setRoot: activating root…");
    await this.activateRoot(handle);
    if (this.state.rootHandle !== handle) {
      log.warn("setRoot: root was not activated");
      return;
    }

    log.info("setRoot: complete");
  }

  /** User declined the optional demo-song offer. */
  dismissDemoOffer(): void {
    this.state.setDemoOfferPending(false);
  }

  /**
   * Download demo songs into the current root and refresh the playlist editor.
   * Online-only (fetches from `public/demo/`).
   */
  async acceptDemoOffer(): Promise<void> {
    const handle = this.state.rootHandle;
    if (!handle) {
      this.state.setDemoOfferPending(false);
      return;
    }
    log.info("acceptDemoOffer: installing demo songs…");
    try {
      await installDemoSongs(handle);
      await loadAndMergeSongs(handle);
      this.state.setDemoOfferPending(false);
      this.state.setPlaylistGettingStartedHintPending(true);
      // Full folder reload (scan + JSON), same path as other disk mutations.
      this.state.emit(StateEvents.SONG_UPDATED);
      log.info("acceptDemoOffer: complete");
    } catch (err) {
      log.warn("acceptDemoOffer: failed:", err);
      throw err;
    }
  }

  /**
   * If the root folder has no files or subfolders, offer optional demo songs.
   */
  private async maybeOfferDemoSongs(
    handle: FileSystemDirectoryHandle,
  ): Promise<void> {
    try {
      if (await isDirectoryEmpty(handle)) {
        log.info("maybeOfferDemoSongs: empty root — offering demo songs");
        this.state.setDemoOfferPending(true);
      }
    } catch (err) {
      log.warn("maybeOfferDemoSongs: could not check whether root is empty:", err);
    }
  }

  private async activateRoot(handle: FileSystemDirectoryHandle): Promise<void> {
    // No writes into the folder until loadSettings decides who the writer is.
    setWritesAllowed(false);
    this.state.setFolderOpenNotice("");
    this.state.setRoot(handle);
    await this.state.updateEditorTabsClosable();
    log.info(`activateRoot: CallerBuddyRoot set to "${handle.name}"`);

    try {
      await withTimeout(
        this.loadRootFromDisk(handle),
        ACTIVATE_IO_MS,
        "activateRoot",
      );
    } catch (err) {
      log.warn("activateRoot: saved folder did not respond:", err);
      this.state.rootHandle = null;
      await this.recoverFromDeadHandle("activateRoot");
      return;
    }

    this.listenForPlaylistChanges();
    this.listenForDiskRefresh();

    log.info("activateRoot: opening playlist editor tab…");
    await this.state.openEditorTab(handle, handle.name);
    // Welcome is only for first launch / reconnect. Once the root is active the
    // handle is authorized — keep Welcome off the tab bar and back stack so
    // Android system Back from the editor does not revive the reconnect UI.
    // (Reset CallerBuddy is the path back to a fresh Welcome.)
    this.state.closeTabByType(TabType.Welcome, { force: true });
    // Off critical path: bak refresh must not block Loading (Drive file I/O can hang).
    this.scheduleSongsJsonBackup();
    await this.maybeOfferDemoSongs(handle);
    log.info("activateRoot: complete");
  }

  // -----------------------------------------------------------------------
  // Settings
  // -----------------------------------------------------------------------

  /** Settings plus playlist restore. Bounded by the caller so a dead folder cannot stick startup. */
  private async loadRootFromDisk(handle: FileSystemDirectoryHandle): Promise<void> {
    log.info("activateRoot: loading settings…");
    await this.loadSettings();
    log.info("activateRoot: settings loaded");

    log.info("activateRoot: restoring playlist…");
    await this.restorePlaylist(handle);
    log.info("activateRoot: playlist restored");
  }

  /** Read CallerBuddySettings.json, distinguishing a missing file from an unreadable one. */
  private async readSettingsFile(): Promise<
    { status: "missing" | "unreadable"; raw: null } | { status: "ok"; raw: Record<string, unknown> }
  > {
    const handle = this.state.rootHandle;
    if (!handle) return { status: "unreadable", raw: null };
    try {
      if (!(await fileExists(handle, SETTINGS_JSON))) return { status: "missing", raw: null };
      const parsed = JSON.parse(await readTextFile(handle, SETTINGS_JSON)) as unknown;
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("CallerBuddySettings.json is not a JSON object");
      }
      return { status: "ok", raw: parsed as Record<string, unknown> };
    } catch (err) {
      log.warn("Could not read CallerBuddySettings.json:", err);
      return { status: "unreadable", raw: null };
    }
  }

  /**
   * Shared fields from the settings file, overlaid with this device's stored fields.
   * The first time a device runs this build it has no stored fields; seed them
   * from the file (older builds kept playlist and panel sizes there).
   */
  private settingsFromFileAndDevice(fileRaw: Record<string, unknown> | null): Settings {
    let device = loadDeviceSettings();
    if (!device) {
      saveDeviceSettings(normalizeSettings(fileRaw ?? {}));
      device = loadDeviceSettings() ?? {};
    }
    const raw = { ...(fileRaw ?? {}), ...device };
    return mergeLegacyLyricsScaleFromDisk(normalizeSettings(raw), raw);
  }

  private async loadSettings(): Promise<void> {
    const file = await this.readSettingsFile();
    this.state.setSettings(this.settingsFromFileAndDevice(file.raw));
    applyLyricsFontScaleFromSettings();
    persistLyricsScaleMirror();
    log.info(`Settings loaded (CallerBuddySettings.json: ${file.status})`);
    await this.applyWriterDecision(file.status);
  }

  /** Set read-only / read-write for both the UI and the file-write guard. */
  private setWriterStatus(isWriter: boolean): void {
    setWritesAllowed(isWriter);
    this.state.setIsWriter(isWriter);
  }

  private async applyWriterDecision(status: SettingsFileStatus): Promise<void> {
    const decision = decideWriter(status, this.state.settings.writer, getDeviceName());
    if (decision.claimAs) {
      try {
        await this.writeWriterName(decision.claimAs);
        log.info(`writer: claimed as "${decision.claimAs}" (no writer was set)`);
      } catch (err) {
        log.warn("writer: could not claim the write lock; staying read-only:", err);
        this.setWriterStatus(false);
      }
      return;
    }
    this.setWriterStatus(decision.isWriter);
    log.info(
      `writer: ${decision.isWriter ? "this device" : `"${this.state.settings.writer}"`} ` +
        `(device name "${getDeviceName()}", settings ${status})`,
    );
  }

  /**
   * Shared fields to keep when rewriting the settings file: the file's values
   * when it exists (so a newer writer name is never overwritten), else memory.
   */
  private sharedSettingsOnDisk(fileRaw: Record<string, unknown> | null) {
    return pickSettings(
      fileRaw ? normalizeSettings(fileRaw) : this.state.settings,
      SHARED_SETTING_KEYS,
    );
  }

  /**
   * Make this device the writer under `name` (Become Writer, rename, or first claim).
   * Re-reads the file so other shared fields are kept, then writes it even
   * though this device may currently be read-only.
   */
  private async writeWriterName(name: string): Promise<void> {
    const handle = this.state.rootHandle;
    const trimmed = name.trim();
    if (!handle) throw new Error("No CallerBuddySongs folder is open.");
    if (!trimmed) throw new Error("A device name is required.");
    const file = await this.readSettingsFile();
    if (file.status === "unreadable") {
      throw new Error("CallerBuddySettings.json could not be read on this device.");
    }
    const shared = { ...this.sharedSettingsOnDisk(file.raw), writer: trimmed };
    await writeTextFileIgnoringReadOnly(
      handle,
      SETTINGS_JSON,
      JSON.stringify(shared, null, 2),
    );
    setDeviceName(trimmed);
    this.state.setSettings({ ...this.state.settings, ...shared });
    this.setWriterStatus(true);
  }

  /** This device's stored name ("" when it has never been named). */
  get deviceName(): string {
    return getDeviceName();
  }

  /**
   * Become Writer (from a read-only device) or rename this writer device.
   * Throws with a user-readable message on failure.
   */
  async becomeWriter(name: string): Promise<void> {
    const wasWriter = this.state.isWriter;
    await this.writeWriterName(name);
    log.info(`writer: this device is now the writer as "${name.trim()}"`);
    if (!wasWriter) this.scheduleSongsJsonBackup();
  }

  /** lastModified of the root CallerBuddySongs.json as this device sees it, or null. */
  async catalogLastModified(): Promise<number | null> {
    const handle = this.state.rootHandle;
    if (!handle) return null;
    return getFileLastModified(handle, "CallerBuddySongs.json");
  }

  /**
   * Apply `patch` in memory and persist it. Device fields go to this device's
   * localStorage. Shared fields are written to CallerBuddySettings.json only on
   * the writer (re-read first so other shared fields are kept); on a read-only
   * device they last for this session.
   */
  async persistSettingsPatch(patch: Partial<Settings>): Promise<void> {
    const { shared, device } = splitSettingsPatch(patch);
    this.state.setSettings({ ...this.state.settings, ...patch });
    saveDeviceSettings(device);
    applyLyricsFontScaleFromSettings();
    persistLyricsScaleMirror();

    const handle = this.state.rootHandle;
    if (!handle || Object.keys(shared).length === 0 || !this.state.isWriter) return;
    try {
      const file = await this.readSettingsFile();
      if (file.status === "unreadable") return;
      const next = { ...this.sharedSettingsOnDisk(file.raw), ...shared };
      await writeTextFile(handle, SETTINGS_JSON, JSON.stringify(next, null, 2));
      log.info("Settings saved to CallerBuddySettings.json");
    } catch (err) {
      log.warn("Could not save CallerBuddySettings.json:", err);
    }
  }

  /** Update a single setting and persist it (see {@link persistSettingsPatch}). */
  async updateSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> {
    await this.persistSettingsPatch({ [key]: value } as Partial<Settings>);
  }

  /**
   * Fire-and-forget CallerBuddySongs.json.bak refresh on the writer, when the
   * .bak file is missing or older than 72h. Off the startup path because Drive
   * file I/O can hang.
   */
  private scheduleSongsJsonBackup(): void {
    const handle = this.state.rootHandle;
    if (!handle || !this.state.isWriter) return;
    void this.runSongsJsonBackup(handle, Date.now());
  }

  private async runSongsJsonBackup(
    handle: FileSystemDirectoryHandle,
    nowMs: number,
  ): Promise<void> {
    try {
      const lastBackupTime = await songsJsonBackupTime(handle);
      if (!isSongsJsonBackupDue(lastBackupTime, nowMs)) {
        log.info(
          `CallerBuddySongs.json.bak: skip (age ${Math.round((nowMs - lastBackupTime) / 3_600_000)}h)`,
        );
        return;
      }
      const exists = await fileExists(handle, "CallerBuddySongs.json");
      if (!exists) {
        log.info("CallerBuddySongs.json.bak: skip (no CallerBuddySongs.json)");
        return;
      }
      const text = await readTextFile(handle, "CallerBuddySongs.json");
      JSON.parse(text);
      await maybeRefreshSongsJsonBackup(handle, text, lastBackupTime, nowMs);
    } catch (err) {
      log.warn("CallerBuddySongs.json.bak: failed:", err);
    }
  }

  // -----------------------------------------------------------------------
  // Soft re-read after cloud sync (focus / visibility)
  // -----------------------------------------------------------------------

  private diskRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private diskRefreshListenerAttached = false;
  private diskRefreshInFlight = false;

  private listenForDiskRefresh(): void {
    if (this.diskRefreshListenerAttached) return;
    this.diskRefreshListenerAttached = true;
    const schedule = () => {
      if (document.visibilityState && document.visibilityState !== "visible") return;
      if (this.diskRefreshTimer) clearTimeout(this.diskRefreshTimer);
      this.diskRefreshTimer = setTimeout(() => {
        this.diskRefreshTimer = null;
        void this.refreshPersistedStateFromDisk();
      }, 400);
    };
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
  }

  /**
   * Re-read the shared settings (timer defaults, writer) and notify editors to
   * soft-reload songs after the window is focused again — typically when
   * Google Drive / OneDrive has synced. A writer that sees another device's
   * name in `writer` becomes read-only here. Device state is not re-read.
   */
  async refreshPersistedStateFromDisk(): Promise<void> {
    const handle = this.state.rootHandle;
    if (!handle) return;
    if (this.diskRefreshInFlight) return;
    this.diskRefreshInFlight = true;
    try {
      const file = await this.readSettingsFile();
      if (file.status === "ok") {
        const shared = pickSettings(normalizeSettings(file.raw), SHARED_SETTING_KEYS);
        const prev = this.state.settings;
        if (SHARED_SETTING_KEYS.some((k) => prev[k] !== shared[k])) {
          this.state.setSettings({ ...prev, ...shared });
          log.info("Shared settings reloaded from disk after focus/visibility");
        }
        const { isWriter } = decideWriter("ok", shared.writer ?? "", getDeviceName());
        // An empty writer here is a transient state; only an explicit claim at load writes it.
        if (shared.writer) this.setWriterStatus(isWriter);
      }
      this.state.emit(StateEvents.DISK_REFRESHED);
    } finally {
      this.diskRefreshInFlight = false;
    }
  }

  // -----------------------------------------------------------------------
  // Playlist persistence
  // -----------------------------------------------------------------------

  /** Debounce handle for persisting playlist changes. */
  private playlistSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private playlistListenerAttached = false;

  /**
   * Subscribe to PLAYLIST_CHANGED so every add/remove/reorder/clear
   * persists the current playlist paths into this device's state.
   */
  private listenForPlaylistChanges(): void {
    if (this.playlistListenerAttached) return;
    this.playlistListenerAttached = true;
    this.state.addEventListener(StateEvents.PLAYLIST_CHANGED, () => {
      if (this.playlistSaveTimer) clearTimeout(this.playlistSaveTimer);
      this.playlistSaveTimer = setTimeout(() => {
        this.playlistSaveTimer = null;
        void this.persistPlaylistPaths();
      }, 500);
    });
  }

  private async persistPlaylistPaths(): Promise<void> {
    const rootHandle = this.state.rootHandle;
    if (!rootHandle) return;
    const paths: string[] = [];
    for (const song of this.state.playlist) {
      await this.ensurePlaylistRelPathForSong(song);
      paths.push(song.playlistRelPath!);
    }
    const playedOut: string[] = [];
    for (const song of this.state.playlist) {
      if (this.state.isPlaylistEntryPlayed(song)) {
        playedOut.push(song.playlistRelPath ?? song.musicFile);
      }
    }
    await this.persistSettingsPatch({
      playlistPaths: paths,
      playlistPlayedPaths: playedOut,
    });
    log.info(`Playlist persisted: ${paths.length} song(s), ${playedOut.length} marked played`);
  }

  /**
   * Set {@link Song.playlistRelPath} from CallerBuddyRoot + song folder (same rules as persist).
   */
  async ensurePlaylistRelPathForSong(song: Song): Promise<void> {
    const rootHandle = this.state.rootHandle;
    if (!rootHandle) return;
    const rootName = rootHandle.name;
    const dirHandle = song.dirHandle ?? rootHandle;
    let rawPath: string | undefined;
    try {
      const segments = await rootHandle.resolve(dirHandle);
      if (segments && segments.length > 0) {
        const decodedSegments = segments.map((s) => {
          try {
            return decodeURIComponent(s);
          } catch {
            return s;
          }
        });
        rawPath = decodedSegments.join("/") + "/" + song.musicFile;
      }
    } catch {
      /* fall through to normalize existing or musicFile */
    }

    if (!rawPath) {
      rawPath = song.playlistRelPath ?? song.musicFile;
    }
    song.playlistRelPath = normalizePlaylistRelPath(rawPath, rootName);
  }

  /** Add to playlist after resolving {@link Song.playlistRelPath}. */
  async addSongToPlaylist(song: Song): Promise<void> {
    await this.ensurePlaylistRelPathForSong(song);
    this.state.addToPlaylist(song);
  }

  async insertSongAtStartOfPlaylist(song: Song): Promise<void> {
    await this.ensurePlaylistRelPathForSong(song);
    this.state.insertAtStartOfPlaylist(song);
  }

  async insertSongInPlaylist(song: Song, index: number): Promise<void> {
    await this.ensurePlaylistRelPathForSong(song);
    this.state.insertInPlaylist(song, index);
  }

  /**
   * After a folder scan, sync playlist entries in that folder to scan filenames
   * (matched by exact musicFile or label) and persist the playlist paths.
   */
  async syncPlaylistFilenamesFromFolder(
    dirHandle: FileSystemDirectoryHandle,
    folderSongs: Song[],
  ): Promise<void> {
    const byFile = new Map(folderSongs.map((s) => [s.musicFile, s]));
    const byLabel = new Map<string, Song>();
    for (const s of folderSongs) {
      if (s.label) byLabel.set(s.label, s);
    }
    let changed = false;
    for (const song of this.state.playlist) {
      if (song.dirHandle !== dirHandle && song.dirHandle?.name !== dirHandle.name) {
        continue;
      }
      const scanned =
        byFile.get(song.musicFile) ??
        (song.label ? byLabel.get(song.label) : undefined);
      if (!scanned) continue;
      if (
        scanned.musicFile === song.musicFile &&
        scanned.lyricsFile === song.lyricsFile
      ) {
        continue;
      }
      song.musicFile = scanned.musicFile;
      song.lyricsFile = scanned.lyricsFile;
      await this.ensurePlaylistRelPathForSong(song);
      changed = true;
      log.info(`Playlist entry synced to scanned filenames: ${scanned.musicFile}`);
    }
    if (changed) {
      await this.persistPlaylistPaths();
    }
  }

  /**
   * Rebuild the in-memory playlist from the paths stored in this device's state.
   * Each path is relative to CallerBuddyRoot (e.g. "Christmas/Song.MP3" or
   * just "Song.MP3" for root-level songs). Loads CallerBuddySongs.json (or scans) from
   * each referenced subfolder to get full metadata.
   */
  private async restorePlaylist(rootHandle: FileSystemDirectoryHandle): Promise<void> {
    const rootName = rootHandle.name;
    const rawPaths = this.state.settings.playlistPaths;
    const rawPlayed = this.state.settings.playlistPlayedPaths;
    const paths = normalizePlaylistRelPaths(rawPaths, rootName);
    const playedPaths = normalizePlaylistRelPaths(rawPlayed, rootName);

    const pathsNeedMigration =
      paths.length !== rawPaths.length ||
      paths.some((p, i) => p !== rawPaths[i]);
    const playedNeedMigration =
      playedPaths.length !== rawPlayed.length ||
      playedPaths.some((p, i) => p !== rawPlayed[i]);
    if (pathsNeedMigration || playedNeedMigration) {
      await this.persistSettingsPatch({
        playlistPaths: paths,
        playlistPlayedPaths: playedPaths,
      });
      log.info("restorePlaylist: migrated playlist paths to CallerBuddyRoot-relative form");
    }

    if (paths.length === 0) {
      this.state.clearPlaylist();
      return;
    }

    const { songs: restored } = await loadPlaylistSongs(rootHandle, paths);
    if (restored.length > 0) {
      this.state.playlist = restored;
      this.state.hydratePlayedPlaylistFromPaths(playedPaths);
      log.info(`restorePlaylist: restored ${restored.length} of ${paths.length} song(s)`);
    } else {
      this.state.clearPlaylist();
    }
  }

  // -----------------------------------------------------------------------
  // Saved playlist files (CallerBuddyRoot/playlists)
  // -----------------------------------------------------------------------

  /** The playlists folder, or null when it does not exist yet. */
  private async getPlaylistsDir(): Promise<FileSystemDirectoryHandle | null> {
    const root = this.state.rootHandle;
    if (!root) return null;
    try {
      return await root.getDirectoryHandle(PLAYLISTS_FOLDER);
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotFoundError") return null;
      if (err instanceof DOMException && err.name === "TypeMismatchError") return null;
      throw err;
    }
  }

  /** Saved playlists, newest first. Empty when the playlists folder does not exist. */
  async listSavedPlaylists(): Promise<SavedPlaylistInfo[]> {
    const dir = await this.getPlaylistsDir();
    if (!dir) return [];
    const result: SavedPlaylistInfo[] = [];
    for (const entry of await listDirectory(dir)) {
      if (entry.kind !== "file" || entry.name.startsWith(".")) continue;
      const modified = await getFileLastModified(dir, entry.name);
      result.push({ name: entry.name, modified: modified ?? 0 });
    }
    result.sort(
      (a, b) =>
        b.modified - a.modified ||
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    return result;
  }

  /**
   * Write the working playlist to playlists/`rawName`, creating the folder on
   * first use and replacing any file with that name (the UI confirms first).
   */
  async savePlaylistToFile(rawName: string): Promise<{ name: string; count: number }> {
    assertWritesAllowed();
    const root = this.state.rootHandle;
    if (!root) throw new Error("No CallerBuddySongs folder is open.");
    const nameError = playlistFileNameError(rawName);
    if (nameError) throw new Error(nameError);
    if (!(await ensurePermission(root))) {
      throw new Error("Write permission is required to save a playlist.");
    }

    const paths: string[] = [];
    for (const song of this.state.playlist) {
      await this.ensurePlaylistRelPathForSong(song);
      paths.push(song.playlistRelPath!);
    }

    const dir = await root.getDirectoryHandle(PLAYLISTS_FOLDER, { create: true });
    const existing = (await listDirectory(dir)).map((e) => e.name);
    const name = findPlaylistName(existing, rawName) ?? rawName.trim();
    await writeTextFile(dir, name, serializePlaylistFile(paths));
    log.info(`savePlaylistToFile: saved "${name}" (${paths.length} song(s))`);
    return { name, count: paths.length };
  }

  /**
   * Replace the working playlist with a saved one. The old playlist is kept
   * for Undo. Songs that no longer exist are skipped and listed in `missing`.
   * Leaves the working playlist alone when none of the songs can be found.
   */
  async restorePlaylistFromFile(
    name: string,
  ): Promise<{ restored: number; missing: string[] }> {
    const root = this.state.rootHandle;
    const dir = await this.getPlaylistsDir();
    if (!root || !dir) throw new Error("There are no saved playlists.");
    const text = await readTextFile(dir, name);
    const paths = normalizePlaylistRelPaths(parsePlaylistFile(text), root.name);
    const { songs, missing } = await loadPlaylistSongs(root, paths);

    const seen = new Set<string>();
    const unique = songs.filter((s) => {
      const key = s.playlistRelPath!.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length > 0) this.state.replacePlaylistWithBackup(unique);
    log.info(
      `restorePlaylistFromFile: "${name}" restored ${unique.length} of ${paths.length} ` +
        `(${missing.length} missing)`,
    );
    return { restored: unique.length, missing };
  }

  async deleteSavedPlaylist(name: string): Promise<void> {
    assertWritesAllowed();
    const dir = await this.getPlaylistsDir();
    if (!dir) return;
    if (!(await ensurePermission(dir))) {
      throw new Error("Write permission is required to delete a playlist.");
    }
    await deleteFile(dir, name);
    log.info(`deleteSavedPlaylist: deleted "${name}"`);
  }

  // -----------------------------------------------------------------------
  // Song operations
  // -----------------------------------------------------------------------

  /**
   * Update a song's metadata and persist to CallerBuddySongs.json in the song's folder.
   * Uses `opts.dirHandle` if provided, else song.dirHandle, else rootHandle.
   */
  async updateSong(
    song: Song,
    opts?: { dirHandle?: FileSystemDirectoryHandle },
  ): Promise<void> {
    const handle = opts?.dirHandle ?? song.dirHandle ?? this.state.rootHandle;
    if (!handle) {
      log.warn(`updateSong: no directory handle for "${song.musicFile}"; skipped persist`);
      return;
    }
    if (!song.dirHandle && !opts?.dirHandle && handle === this.state.rootHandle) {
      log.debug(
        `updateSong: using CallerBuddy root for "${song.musicFile}" (song.dirHandle unset)`,
      );
    }

    const key = song.musicFile.toLowerCase();
    try {
      const folderSongs = await loadSongsJson(handle);
      const folderIdx = folderSongs.findIndex(
        (s) => s.musicFile.toLowerCase() === key,
      );
      if (folderIdx >= 0) {
        folderSongs[folderIdx] = song;
      } else {
        song.orderAdded = nextOrderAdded(folderSongs);
        folderSongs.push(song);
      }
      await saveSongsJson(handle, folderSongs);
      this.state.emit(StateEvents.SONG_UPDATED);
    } catch (err) {
      if (err instanceof ReadOnlyError) {
        log.info(`updateSong: read-only device; "${song.musicFile}" change not saved`);
      } else {
        log.warn("Could not persist song update:", err);
      }
    }
  }

  /**
   * Permanently delete a song: audio file, lyrics file (if present), and its
   * CallerBuddySongs.json entry. Also removes playlist rows and closes the player if this
   * song is currently playing.
   */
  async deleteSong(song: Song): Promise<void> {
    const handle = song.dirHandle ?? this.state.rootHandle;
    if (!handle) {
      log.warn(`deleteSong: no directory handle for "${song.musicFile}"`);
      throw new Error("No folder is available to delete this song from.");
    }

    const granted = await ensurePermission(handle);
    if (!granted) {
      throw new Error("Write permission is required to delete a song.");
    }

    await this.ensurePlaylistRelPathForSong(song);
    const deleteKey = (song.playlistRelPath ?? song.musicFile).toLowerCase();
    const current = this.state.currentSong;
    if (current) {
      await this.ensurePlaylistRelPathForSong(current);
      const currentKey = (current.playlistRelPath ?? current.musicFile).toLowerCase();
      if (currentKey === deleteKey) {
        // Confirmed delete: skip unsaved-lyrics prompt; files are going away.
        await this.finalizeSongPlayClose();
      }
    }

    try {
      await deleteFile(handle, song.musicFile);
      log.info(`deleteSong: removed audio "${song.musicFile}"`);
    } catch (err) {
      log.error(`deleteSong: failed to remove audio "${song.musicFile}":`, err);
      throw err;
    }

    const lyricsName = song.lyricsFile.trim() || lyricsFilenameFor(song.musicFile);
    if (lyricsName) {
      try {
        if (await fileExists(handle, lyricsName)) {
          await deleteFile(handle, lyricsName);
          log.info(`deleteSong: removed lyrics "${lyricsName}"`);
        }
      } catch (err) {
        log.warn(`deleteSong: could not remove lyrics "${lyricsName}":`, err);
      }
    }

    const key = song.musicFile.toLowerCase();
    try {
      const folderSongs = await loadSongsJson(handle);
      const next = folderSongs.filter((s) => s.musicFile.toLowerCase() !== key);
      if (next.length !== folderSongs.length) {
        await saveSongsJson(handle, next);
        log.info(`deleteSong: removed "${song.musicFile}" from CallerBuddySongs.json`);
      }
    } catch (err) {
      log.warn("deleteSong: could not update CallerBuddySongs.json:", err);
    }

    this.state.removeSongOccurrencesFromPlaylist(song);
    this.state.emit(StateEvents.SONG_UPDATED);
  }

  /**
   * Rename a song's audio (and lyrics, if present) files and update
   * CallerBuddySongs.json. When {@link destDir} is another folder, the files
   * are moved and both catalogs are updated.
   *
   * Preserves all other metadata (rank, play history, loop points, etc.).
   *
   * @param opts.keepFilename  Move only: keep the current file names and label/title.
   * @param opts.silent  Skip the SONG_UPDATED event (caller emits once for a batch).
   * @returns `{ ok: true }` on success, or `{ ok: false, conflictName }` when
   *   another file already uses the target name (dialog should ask again).
   */
  async renameSong(
    song: Song,
    newLabel: string,
    newTitle: string,
    destDir?: FileSystemDirectoryHandle | null,
    opts?: { keepFilename?: boolean; silent?: boolean },
  ): Promise<{ ok: true } | { ok: false; conflictName: string }> {
    const sourceDir = song.dirHandle ?? this.state.rootHandle;
    if (!sourceDir) {
      throw new Error("No folder is available to rename this song in.");
    }
    const destHandle = destDir ?? sourceDir;
    const moving = !(await isSameDirectory(sourceDir, destHandle));

    const grantedSource = await ensurePermission(sourceDir);
    if (!grantedSource) {
      throw new Error("Write permission is required to rename a song.");
    }
    if (moving) {
      const grantedDest = await ensurePermission(destHandle);
      if (!grantedDest) {
        throw new Error("Write permission is required to move a song.");
      }
    }

    const keep = !!opts?.keepFilename;
    const label = keep ? song.label : sanitizeFilenamePart(newLabel);
    const title = keep ? song.title : sanitizeFilenamePart(newTitle);
    if (!label && !title) {
      throw new Error("Enter a label and/or title for the new filename.");
    }

    const newMusicFile = keep
      ? song.musicFile
      : musicFilenameFromParts(label, title, extensionOf(song.musicFile) || ".mp3");
    const oldMusicFile = song.musicFile;
    const sameMusicName =
      !moving && oldMusicFile.toLowerCase() === newMusicFile.toLowerCase();

    if (!sameMusicName && (await fileExists(destHandle, newMusicFile))) {
      return { ok: false, conflictName: newMusicFile };
    }

    const oldLyricsFile =
      song.lyricsFile.trim() ||
      ((await fileExists(sourceDir, lyricsFilenameFor(oldMusicFile)))
        ? lyricsFilenameFor(oldMusicFile)
        : "");
    const newLyricsFile = oldLyricsFile
      ? lyricsFilenameFor(newMusicFile)
      : "";
    const sameLyricsName =
      !moving &&
      (!oldLyricsFile ||
        !newLyricsFile ||
        oldLyricsFile.toLowerCase() === newLyricsFile.toLowerCase());

    if (
      oldLyricsFile &&
      newLyricsFile &&
      !sameLyricsName &&
      (await fileExists(destHandle, newLyricsFile))
    ) {
      return { ok: false, conflictName: newLyricsFile };
    }

    await this.ensurePlaylistRelPathForSong(song);
    const oldSongSnapshot: Song = { ...song };

    if (moving || oldMusicFile !== newMusicFile) {
      await moveFile(sourceDir, destHandle, oldMusicFile, newMusicFile);
      log.info(
        `renameSong: audio "${oldMusicFile}" → "${destHandle.name}/${newMusicFile}"`,
      );
    }

    if (oldLyricsFile && newLyricsFile && (moving || oldLyricsFile !== newLyricsFile)) {
      try {
        if (await fileExists(sourceDir, oldLyricsFile)) {
          await moveFile(sourceDir, destHandle, oldLyricsFile, newLyricsFile);
          log.info(
            `renameSong: lyrics "${oldLyricsFile}" → "${destHandle.name}/${newLyricsFile}"`,
          );
        }
      } catch (err) {
        log.warn(`renameSong: could not move lyrics "${oldLyricsFile}":`, err);
        if (moving) throw err;
      }
    }

    const updated: Song = {
      ...song,
      label,
      title: title || label || song.title,
      musicFile: newMusicFile,
      lyricsFile: newLyricsFile || "",
      dirHandle: destHandle,
    };
    delete updated.playlistRelPath;

    const oldKey = oldMusicFile.toLowerCase();
    try {
      if (moving) {
        const destSongs = await loadSongsJson(destHandle);
        const destIdx = destSongs.findIndex(
          (s) => s.musicFile.toLowerCase() === updated.musicFile.toLowerCase(),
        );
        if (destIdx >= 0) {
          destSongs[destIdx] = { ...destSongs[destIdx], ...updated };
        } else {
          destSongs.push(updated);
        }
        await saveSongsJson(destHandle, destSongs);
        log.info(
          `renameSong: added "${updated.musicFile}" to "${destHandle.name}" catalog`,
        );

        const sourceSongs = await loadSongsJson(sourceDir);
        await saveSongsJson(
          sourceDir,
          sourceSongs.filter((s) => s.musicFile.toLowerCase() !== oldKey),
        );
        log.info(
          `renameSong: removed "${oldMusicFile}" from "${sourceDir.name}" catalog`,
        );
      } else {
        const folderSongs = await loadSongsJson(sourceDir);
        const folderIdx = folderSongs.findIndex(
          (s) => s.musicFile.toLowerCase() === oldKey,
        );
        if (folderIdx >= 0) {
          folderSongs[folderIdx] = {
            ...folderSongs[folderIdx],
            label: updated.label,
            title: updated.title,
            musicFile: updated.musicFile,
            lyricsFile: updated.lyricsFile,
          };
        } else {
          folderSongs.push(updated);
        }
        await saveSongsJson(sourceDir, folderSongs);
        log.info(`renameSong: updated CallerBuddySongs.json for "${updated.musicFile}"`);
      }
    } catch (err) {
      log.warn("renameSong: could not update CallerBuddySongs.json:", err);
      throw err;
    }

    await this.ensurePlaylistRelPathForSong(updated);
    this.state.replaceSongInPlaylist(oldSongSnapshot, updated);

    const current = this.state.currentSong;
    if (current) {
      const curKey = (current.playlistRelPath ?? current.musicFile).toLowerCase();
      const snapKey = (
        oldSongSnapshot.playlistRelPath ?? oldSongSnapshot.musicFile
      ).toLowerCase();
      if (curKey === snapKey) {
        this.state.currentSong = {
          ...current,
          label: updated.label,
          title: updated.title,
          musicFile: updated.musicFile,
          lyricsFile: updated.lyricsFile,
          playlistRelPath: updated.playlistRelPath,
          dirHandle: updated.dirHandle ?? current.dirHandle,
        };
      }
    }

    // Mutate the caller's song object so in-memory table rows stay consistent
    // until SONG_UPDATED reloads from disk.
    song.label = updated.label;
    song.title = updated.title;
    song.musicFile = updated.musicFile;
    song.lyricsFile = updated.lyricsFile;
    song.playlistRelPath = updated.playlistRelPath;
    song.dirHandle = updated.dirHandle;

    if (!opts?.silent) this.state.emit(StateEvents.SONG_UPDATED);
    return { ok: true };
  }

  /**
   * Move every song directly in `sourceDir` (not its subfolders) to `destDir`,
   * keeping file names and song metadata. Songs whose files already exist in
   * `destDir` are skipped.
   */
  async moveAllSongsInFolder(
    sourceDir: FileSystemDirectoryHandle,
    destDir: FileSystemDirectoryHandle,
  ): Promise<{ moved: string[]; skipped: string[]; failed: string[] }> {
    assertWritesAllowed();
    const result = { moved: [] as string[], skipped: [] as string[], failed: [] as string[] };
    if (await isSameDirectory(sourceDir, destDir)) return result;

    const songs = await loadAndMergeSongs(sourceDir);
    log.info(`moveAllSongsInFolder: ${songs.length} songs "${sourceDir.name}" → "${destDir.name}"`);
    for (const song of songs) {
      song.dirHandle = sourceDir;
      try {
        const r = await this.renameSong(song, song.label, song.title, destDir, {
          keepFilename: true,
          silent: true,
        });
        (r.ok ? result.moved : result.skipped).push(song.musicFile);
      } catch (err) {
        log.warn(`moveAllSongsInFolder: "${song.musicFile}" failed:`, err);
        result.failed.push(song.musicFile);
      }
    }
    this.state.emit(StateEvents.SONG_UPDATED);
    log.info(
      `moveAllSongsInFolder: moved=${result.moved.length} skipped=${result.skipped.length} ` +
        `failed=${result.failed.length}`,
    );
    return result;
  }

  /** Counts of what lives in a folder, at any depth (for the delete confirmation). */
  async summarizeFolder(
    dir: FileSystemDirectoryHandle,
  ): Promise<{ songs: number; subfolders: number; files: number }> {
    const sum = { songs: 0, subfolders: 0, files: 0 };
    for (const entry of await listDirectory(dir)) {
      if (entry.kind === "directory") {
        sum.subfolders++;
        const inner = await this.summarizeFolder(await dir.getDirectoryHandle(entry.name));
        sum.songs += inner.songs;
        sum.subfolders += inner.subfolders;
        sum.files += inner.files;
      } else {
        sum.files++;
        if (isMusicFile(entry.name)) sum.songs++;
      }
    }
    return sum;
  }

  /**
   * Permanently delete a subfolder of `parent` and everything in it. Closes
   * editor tabs and the player for anything inside it, and drops its songs
   * from the playlist.
   */
  async deletePlaylistSubfolder(parent: FileSystemDirectoryHandle, name: string): Promise<void> {
    assertWritesAllowed();
    if (!(await ensurePermission(parent))) {
      throw new Error("Write permission is required to delete a folder.");
    }
    const folder = await parent.getDirectoryHandle(name);

    for (const tab of [...this.state.tabs]) {
      if (tab.type !== TabType.PlaylistEditor) continue;
      const handle = (tab.data as { dirHandle?: FileSystemDirectoryHandle } | undefined)?.dirHandle;
      if (handle && (await isInsideFolder(folder, handle))) {
        this.state.closeTab(tab.id, { force: true });
      }
    }
    const current = this.state.currentSong;
    if (current?.dirHandle && (await isInsideFolder(folder, current.dirHandle))) {
      await this.finalizeSongPlayClose();
    }

    const root = this.state.rootHandle;
    const segments = root ? await root.resolve(folder).catch(() => null) : null;
    if (segments && segments.length > 0) {
      this.state.removePlaylistEntriesUnderFolder(segments.map(decodePathSegment).join("/"));
    }

    await parent.removeEntry(name, { recursive: true });
    log.info(`deletePlaylistSubfolder: deleted "${name}" from "${parent.name}"`);
  }

  /** CallerBuddyRoot and every nested song folder, for the rename/move folder picker. */
  async listPlaylistFolders(): Promise<FolderRef[]> {
    const root = this.state.rootHandle;
    if (!root) return [];
    const folders = await listDirectoriesRecursive(root);
    return folders.filter((f) => !isPlaylistsFolderPath(f.relPath));
  }

  /** Read the lyrics file for a song. Returns the HTML/MD text or empty string. */
  async loadLyrics(song: Song): Promise<string> {
    const handle = song.dirHandle ?? this.state.rootHandle;
    if (!song.lyricsFile || !handle) return "";
    try {
      return await readTextFile(handle, song.lyricsFile);
    } catch (err) {
      log.warn(`Could not load lyrics for "${song.title}":`, err);
      return "";
    }
  }

  /**
   * Save lyrics Markdown to the song's lyrics file.
   * If the song had no lyrics file (new creation), updates song.lyricsFile
   * in-memory and persists the change to CallerBuddySongs.json.
   */
  async saveLyrics(song: Song, lyricsFilename: string, markdownContent: string): Promise<void> {
    const handle = song.dirHandle ?? this.state.rootHandle;
    if (!handle || !lyricsFilename) return;

    await writeTextFile(handle, lyricsFilename, markdownContent);
    log.info(`Lyrics saved to "${lyricsFilename}"`);

    if (song.lyricsFile !== lyricsFilename) {
      song.lyricsFile = lyricsFilename;
      await this.updateSong(song);
      log.info(`Song "${song.title}" now references lyrics file "${lyricsFilename}"`);
    }
  }

  /** Load and decode the audio data for a song, prepare the audio engine. */
  async loadSongAudio(song: Song): Promise<void> {
    const handle = song.dirHandle ?? this.state.rootHandle;
    if (!handle) {
      this.lastLoadedSongDirHandle = null;
      return;
    }
    this.lastLoadedSongDirHandle = handle;
    try {
      const t0 = performance.now();
      const data = await readBinaryFile(handle, song.musicFile);
      const t1 = performance.now();
      await this.audio.loadAudio(data);
      const t2 = performance.now();
      this.audio.setVolume(song.volume);
      const { start, end } = effectiveAudioLoopPoints(song, this.audio.getDuration());
      this.audio.setLoopPoints(start, end);
      this.audio.setPitch(song.pitch);
      this.audio.setTempo(song.deltaTempo, song.originalTempo);
      const t3 = performance.now();
      log.info(
        `loadSongAudio: read=${(t1 - t0).toFixed(1)}ms decode=${(t2 - t1).toFixed(1)}ms setup=${(t3 - t2).toFixed(1)}ms total=${(t3 - t0).toFixed(1)}ms`,
      );
    } catch (err) {
      this.lastLoadedSongDirHandle = null;
      await logSongAudioLoadFailure(song, handle, this.state.rootHandle, err);
      throw err;
    }
  }

  // -----------------------------------------------------------------------
  // BPM detection (background, per-folder)
  // -----------------------------------------------------------------------

  /** Tracks which folders currently have BPM detection running (by handle name). */
  private bpmDetectionActive = new Set<string>();

  /**
   * Run BPM detection for songs in a specific folder that have originalTempo === 0.
   * Called by each playlist-editor instance after loading its folder.
   *
   * @param dirHandle  The folder containing the songs' audio files.
   * @param songs      The song list to analyze (mutated in place).
   * @param onUpdate   Callback fired when any song's BPM is updated, receives
   *                   the full (mutated) songs array so the editor can refresh.
   */
  async detectBpmForSongs(
    dirHandle: FileSystemDirectoryHandle,
    songs: Song[],
    onUpdate: (songs: Song[]) => void,
  ): Promise<void> {
    const folderKey = dirHandle.name;
    if (this.bpmDetectionActive.has(folderKey)) {
      log.info(`BPM detection already running for "${folderKey}", skipping`);
      return;
    }

    const needsBpm = songs.filter((s) => s.originalTempo === 0);
    if (needsBpm.length === 0) {
      log.info(`All songs in "${folderKey}" already have BPM data`);
      return;
    }

    this.bpmDetectionActive.add(folderKey);
    log.info(`Starting BPM detection for ${needsBpm.length} songs in "${folderKey}"…`);

    let detected = 0;
    for (const song of needsBpm) {
      try {
        const audioData = await readBinaryFile(dirHandle, song.musicFile);
        const bpm = await detectBPM(audioData);
        if (bpm > 0) {
          song.originalTempo = bpm;
          detected++;
          log.info(`BPM for "${song.title}": ${bpm}`);
          onUpdate(songs);
        }
      } catch (err) {
        log.warn(`BPM detection failed for "${song.title}":`, err);
      }
    }

    if (detected > 0) {
      try {
        // Re-read before write so play-history / rank edits from another device
        // are not wiped by a stale in-memory folder list.
        const folderSongs = await loadSongsJson(dirHandle);
        for (const song of needsBpm) {
          if (song.originalTempo <= 0) continue;
          const key = song.musicFile.toLowerCase();
          const idx = folderSongs.findIndex((s) => s.musicFile.toLowerCase() === key);
          if (idx >= 0) {
            folderSongs[idx] = { ...folderSongs[idx], originalTempo: song.originalTempo };
          } else {
            folderSongs.push(song);
          }
        }
        await saveSongsJson(dirHandle, folderSongs);
        log.info(`BPM detection for "${folderKey}": ${detected}/${needsBpm.length} songs updated`);
      } catch (err) {
        log.warn(`Could not persist BPM results for "${folderKey}":`, err);
      }
    } else {
      log.info(`BPM detection for "${folderKey}": no songs could be analyzed`);
    }

    this.bpmDetectionActive.delete(folderKey);
  }

  // -----------------------------------------------------------------------
  // Folder tab management
  // -----------------------------------------------------------------------

  /**
   * Open a subfolder in a new playlist editor tab.
   * Prevents duplicate tabs for the same folder.
   */
  async openFolderTab(
    dirHandle: FileSystemDirectoryHandle,
    folderName: string,
  ): Promise<void> {
    await this.state.openEditorTab(dirHandle, folderName);
  }

  // -----------------------------------------------------------------------
  // Playlist → play flow
  // -----------------------------------------------------------------------

  /** Open the playlist play view. */
  openPlaylistPlay(): void {
    this.state.openSingletonTab(TabType.PlaylistPlay, "Now Playing", true);
  }

  /** Open the song play view for a specific song. Starts playback after load. */
  async openSongPlay(
    song: Song,
    opts?: { closeNowPlayingWhenDone?: boolean },
  ): Promise<void> {
    this.closeNowPlayingWhenSongPlayCloses = opts?.closeNowPlayingWhenDone ?? false;
    const t0 = performance.now();
    await this.audio.ensureContextRunning();
    const t1 = performance.now();
    try {
      await this.loadSongAudio(song);
    } catch (err) {
      this.closeNowPlayingWhenSongPlayCloses = false;
      this.state.setUserError(
        `Could not play "${song.title}": ${formatUnknownError(err)}`,
      );
      return;
    }
    this.state.clearUserError();
    const t2 = performance.now();
    this.state.setCurrentSong(song);
    await this.audio.play();
    const t3 = performance.now();
    log.info(
      `openSongPlay: ctxResume=${(t1 - t0).toFixed(1)}ms loadSongAudio=${(t2 - t1).toFixed(1)}ms play=${(t3 - t2).toFixed(1)}ms total=${(t3 - t0).toFixed(1)}ms`,
    );
    this.state.openSingletonTab(
      TabType.SongPlay,
      song.title,
      true,
      { song },
    );
  }

  /** song-play registers while mounted; cleared on disconnect. */
  setSongPlayUnsavedGuard(fn: (() => Promise<boolean>) | null): void {
    this.songPlayUnsavedGuard = fn;
  }

  /** Run the unsaved-lyrics prompt if needed. True = OK to leave / close. */
  async runSongPlayUnsavedGuard(): Promise<boolean> {
    if (!this.songPlayUnsavedGuard) return true;
    return this.songPlayUnsavedGuard();
  }

  /**
   * Append one qualifying play to CallerBuddyHistory.csv.
   * Recorded even when CallerBuddySongs.json was already updated earlier today.
   */
  private async recordQualifyingPlayHistory(
    song: Song,
    persistDirHandle: FileSystemDirectoryHandle | null,
    nowMs: number,
  ): Promise<void> {
    const root = this.state.rootHandle;
    if (!root) {
      log.warn(`song history: no CallerBuddyRoot; skipped "${song.musicFile}"`);
      return;
    }
    try {
      if (!song.dirHandle && persistDirHandle) song.dirHandle = persistDirHandle;
      await this.ensurePlaylistRelPathForSong(song);
      const path = song.playlistRelPath || song.musicFile;
      await appendSongHistory(root, {
        path,
        playedAt: formatLocalPlayedAt(nowMs),
      });
      log.info(`song history: appended "${path}"`);
    } catch (err) {
      log.warn("song history: could not append:", err);
    }
  }

  /**
   * Tear down song play (stop audio, optionally persist play history, remove tab, clear current song).
   * Idempotent: no-op if there is no song play tab and no current song.
   */
  async finalizeSongPlayClose(): Promise<void> {
    const tab = this.state.tabs.find((t) => t.type === TabType.SongPlay);
    const song = this.state.currentSong;
    if (!tab && !song) {
      this.lastLoadedSongDirHandle = null;
      return;
    }

    const alsoCloseNowPlaying = this.closeNowPlayingWhenSongPlayCloses;

    const persistDirHandle = this.lastLoadedSongDirHandle;
    const session = this.songPlaySession;
    this.songPlaySession = null;

    if (song && session) {
      const duration = this.audio.getDuration();
      const ratio = tempoRatioFromSong(song);
      const threshold = qualifyingPlayWallSeconds(duration, ratio);
      const qualifies =
        session.naturalEnd ||
        (Number.isFinite(threshold) && session.accumulatedPlayingWallSec >= threshold);
      if (qualifies) {
        const nowMs = Date.now();
        this.state.setLastSongEndedMs(nowMs);
        if (!this.practiceMode && this.state.isWriter) {
          await this.recordQualifyingPlayHistory(song, persistDirHandle, nowMs);
          if (shouldRefreshPlayStats(song.lastUsed, nowMs)) {
            const deltaDays = daysSinceLastUsedMs(song.lastUsed, nowMs);
            const wNew = nextPlayWeight(song.playWeight, deltaDays);
            const updated = { ...song, lastUsed: lastUsedIsoFromMs(nowMs), playWeight: wNew };
            await this.updateSong(updated, {
              dirHandle: persistDirHandle ?? undefined,
            });
          }
        }
      }
    }

    this.lastLoadedSongDirHandle = null;
    this.audio.stop();
    this.state.setCurrentSong(null);
    this.state.closeTabByType(TabType.SongPlay);

    if (alsoCloseNowPlaying) {
      this.closeNowPlayingWhenSongPlayCloses = false;
      this.state.closeTabByType(TabType.PlaylistPlay);
    }
  }

  /**
   * Close the song play tab after an optional unsaved-lyrics prompt.
   * @returns false if the user chose not to save and the close was aborted.
   */
  async closeSongPlay(): Promise<boolean> {
    if (!(await this.runSongPlayUnsavedGuard())) {
      return false;
    }
    await this.finalizeSongPlayClose();
    return true;
  }

  /**
   * Create a subfolder in a playlist editor folder.
   *
   * @returns `{ ok: true, name }` on success, or `{ ok: false, reason }` when
   *   the name is empty/invalid or already used.
   */
  async createPlaylistSubfolder(
    parent: FileSystemDirectoryHandle,
    rawName: string,
  ): Promise<
    | { ok: true; name: string }
    | { ok: false; reason: "empty" | "conflict" }
  > {
    assertWritesAllowed();
    const granted = await ensurePermission(parent);
    if (!granted) {
      throw new Error("Write permission is required to create a folder.");
    }

    const name = sanitizeFilenamePart(rawName);
    if (!name || name === "." || name === "..") {
      return { ok: false, reason: "empty" };
    }

    const entries = await listDirectory(parent);
    if (entries.some((e) => e.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, reason: "conflict" };
    }

    await parent.getDirectoryHandle(name, { create: true });
    log.info(`createPlaylistSubfolder: created "${name}" in "${parent.name}"`);
    return { ok: true, name };
  }

  // -----------------------------------------------------------------------
  // Song onboarding (ZIP or folder import)
  // -----------------------------------------------------------------------

  /** Abstraction over the import source (ZIP archive or unpacked folder). */
  private onboardingSource: OnboardingSource | null = null;
  /**
   * Read a ZIP file, analyze its contents, and open the song-onboard review tab.
   */
  async openSongOnboard(file: File): Promise<void> {
    const targetDir = this.resolveImportTargetDir();
    if (!targetDir) {
      log.error("openSongOnboard: import requires an active playlist editor");
      return;
    }
    const destFolderName = await this.importTargetFolderLabel(targetDir);
    log.info(
      `openSongOnboard: reading ZIP "${file.name}" (${file.size} bytes), dest="${destFolderName}"…`,
    );
    const data = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(data);

    const entryPaths: string[] = [];
    zip.forEach((relativePath, entry) => {
      if (!entry.dir) entryPaths.push(relativePath);
    });
    log.info(`openSongOnboard: ZIP contains ${entryPaths.length} files`);

    this.onboardingSource = {
      type: "zip",
      targetDir,
      readText: async (path) => {
        const entry = zip.file(path);
        if (!entry) throw new Error(`ZIP entry not found: ${path}`);
        return entry.async("string");
      },
      readBinary: async (path) => {
        const entry = zip.file(path);
        if (!entry) throw new Error(`ZIP entry not found: ${path}`);
        return entry.async("arraybuffer");
      },
    };

    const proposal = await analyzeZipForOnboarding(
      file.name,
      entryPaths,
      this.onboardingSource.readText,
      this.onboardingSource.readBinary,
    );
    log.info(`openSongOnboard: proposal — label="${proposal.label}", title="${proposal.title}"`);

    this.state.openSingletonTab(
      TabType.SongOnboard,
      `Import: ${proposal.title || file.name}`,
      true,
      {
        proposal,
        sourceName: file.name,
        sourceType: "zip" as const,
        destFolderName,
      },
    );
  }

  /**
   * Enumerate an unpacked folder, analyze its contents, and open the
   * song-onboard review tab — same flow as openSongOnboard but for a folder.
   */
  async openSongOnboardFromFolder(dirHandle: FileSystemDirectoryHandle): Promise<void> {
    const targetDir = this.resolveImportTargetDir();
    if (!targetDir) {
      log.error("openSongOnboardFromFolder: import requires an active playlist editor");
      return;
    }
    const destFolderName = await this.importTargetFolderLabel(targetDir);
    log.info(
      `openSongOnboardFromFolder: enumerating "${dirHandle.name}", dest="${destFolderName}"…`,
    );

    const entryPaths = await listFilesRecursive(dirHandle);
    log.info(`openSongOnboardFromFolder: folder contains ${entryPaths.length} files`);

    this.onboardingSource = {
      type: "folder",
      targetDir,
      readText: async (path) => {
        const file = await getFileByPath(dirHandle, path);
        return file.text();
      },
      readBinary: async (path) => {
        const file = await getFileByPath(dirHandle, path);
        return file.arrayBuffer();
      },
    };

    const folderName = dirHandle.name;
    const proposal = await analyzeZipForOnboarding(
      folderName,
      entryPaths,
      this.onboardingSource.readText,
      this.onboardingSource.readBinary,
    );
    log.info(`openSongOnboardFromFolder: proposal — label="${proposal.label}", title="${proposal.title}"`);

    this.state.openSingletonTab(
      TabType.SongOnboard,
      `Import: ${proposal.title || folderName}`,
      true,
      {
        proposal,
        sourceName: folderName,
        sourceType: "folder" as const,
        destFolderName,
      },
    );
  }

  /**
   * Finalize the import: read the selected MP3 from the source, write the
   * MP3 and normalized HTML to the target folder, and refresh the song list.
   *
   * @param proposal  The (possibly user-edited) onboarding proposal
   * @returns true if the import succeeded
   */
  async importSong(proposal: OnboardingProposal): Promise<boolean> {
    const source = this.onboardingSource;
    if (!source) {
      log.error("importSong: no onboarding source loaded");
      return false;
    }

    const dirHandle = this.getImportTargetDir();
    if (!dirHandle) {
      log.error("importSong: no target directory");
      return false;
    }
    assertWritesAllowed();
    log.info(`importSong: writing into "${dirHandle.name}"`);

    // Read and write the MP3
    if (proposal.selectedMp3) {
      log.info(`importSong: reading MP3 "${proposal.selectedMp3}"…`);
      const mp3Data = await source.readBinary(proposal.selectedMp3);
      await writeBinaryFile(dirHandle, proposal.destMp3Name, mp3Data);
      log.info(`importSong: wrote "${proposal.destMp3Name}" (${mp3Data.byteLength} bytes)`);
    }

    // Write the normalized HTML lyrics
    if (proposal.lyricsMarkdown && proposal.destLyricsName) {
      await writeTextFile(dirHandle, proposal.destLyricsName, proposal.lyricsMarkdown);
      log.info(`importSong: wrote "${proposal.destLyricsName}"`);
    }

    // Refresh the song list for the target folder
    try {
      const merged = await loadAndMergeSongs(dirHandle);
      await this.syncPlaylistFilenamesFromFolder(dirHandle, merged);
      log.info("importSong: song list refreshed");
    } catch (err) {
      log.warn("importSong: could not refresh song list:", err);
    }

    // Clean up
    this.onboardingSource = null;

    // Close the onboard tab
    this.state.closeTabByType(TabType.SongOnboard);

    this.state.emit(StateEvents.SONGS_LOADED);
    log.info("importSong: complete");
    return true;
  }

  /**
   * Return destination filenames that already exist in the import target folder.
   * Used by the onboard UI to warn before overwriting.
   */
  async findImportDestCollisions(
    destMp3Name: string,
    destLyricsName: string,
  ): Promise<string[]> {
    const dirHandle = this.getImportTargetDir();
    if (!dirHandle) return [];
    const conflicts: string[] = [];
    if (destMp3Name.trim()) {
      try {
        if (await fileExists(dirHandle, destMp3Name)) {
          conflicts.push(destMp3Name);
        }
      } catch (err) {
        log.warn(`findImportDestCollisions: could not check "${destMp3Name}":`, err);
      }
    }
    if (destLyricsName.trim()) {
      try {
        if (await fileExists(dirHandle, destLyricsName)) {
          conflicts.push(destLyricsName);
        }
      } catch (err) {
        log.warn(`findImportDestCollisions: could not check "${destLyricsName}":`, err);
      }
    }
    return conflicts;
  }

  /**
   * Directory to write imported song files into.
   * Captured when the import starts from a playlist editor (see
   * {@link resolveImportTargetDir}), because the onboard tab is active by
   * the time Import is pressed.
   */
  private getImportTargetDir(): FileSystemDirectoryHandle | null {
    return this.onboardingSource?.targetDir ?? null;
  }

  /**
   * The active playlist editor's folder, or null if that is not the
   * current window. Import is only offered from a playlist editor.
   */
  private resolveImportTargetDir(): FileSystemDirectoryHandle | null {
    return this.state.importTargetDir();
  }

  /** CallerBuddyRoot-relative path for the import destination, or the folder name. */
  private async importTargetFolderLabel(
    dir: FileSystemDirectoryHandle | null,
  ): Promise<string> {
    if (!dir) return "";
    const root = this.state.rootHandle;
    if (!root) return dir.name;
    try {
      const segments = await root.resolve(dir);
      if (!segments) return dir.name;
      if (segments.length === 0) return root.name;
      return segments.map(decodePathSegment).join("/");
    } catch {
      return dir.name;
    }
  }

  /** Read a text entry from the current onboarding source (ZIP or folder). */
  async readOnboardingEntry(path: string): Promise<string> {
    if (!this.onboardingSource) throw new Error("No onboarding source loaded");
    return this.onboardingSource.readText(path);
  }

  /** Read a binary entry from the current onboarding source (ZIP or folder). */
  async readOnboardingBinary(path: string): Promise<ArrayBuffer> {
    if (!this.onboardingSource) throw new Error("No onboarding source loaded");
    return this.onboardingSource.readBinary(path);
  }

  // -----------------------------------------------------------------------
  // Bulk import (many songs from one folder)
  // -----------------------------------------------------------------------

  /** Source folder and the playlist editor folder it imports into. */
  private bulkImportSource: {
    sourceDir: FileSystemDirectoryHandle;
    baseDir: FileSystemDirectoryHandle;
  } | null = null;

  /** Pair music and lyrics files in the top level of a folder and open the Bulk Import tab. */
  async openBulkImport(sourceDir: FileSystemDirectoryHandle): Promise<void> {
    const baseDir = this.resolveImportTargetDir();
    if (!baseDir) {
      log.error("openBulkImport: import requires an active playlist editor");
      return;
    }
    const destFolderName = await this.importTargetFolderLabel(baseDir);
    const fileNames = (await listDirectory(sourceDir))
      .filter((e) => e.kind === "file")
      .map((e) => e.name);
    const { rows, unused } = analyzeBulkImportFolder(fileNames);
    log.info(
      `openBulkImport: "${sourceDir.name}" has ${fileNames.length} files, ` +
        `${rows.length} songs, ${unused.length} unused; dest="${destFolderName}"`,
    );
    this.bulkImportSource = { sourceDir, baseDir };
    this.state.openSingletonTab(TabType.BulkImport, `Bulk Import: ${sourceDir.name}`, true, {
      sourceName: sourceDir.name,
      destFolderName,
      rows,
      unused,
      targetFolder: "",
    } satisfies BulkImportTabData);
  }

  /**
   * Lower-cased names of files already in the bulk import target folder.
   * Empty when the folder does not exist yet.
   */
  async bulkImportExistingNames(targetFolder: string): Promise<Set<string>> {
    const names = new Set<string>();
    const segments = parseTargetSubfolder(targetFolder);
    const base = this.bulkImportSource?.baseDir;
    if (!base || !segments) return names;
    let dir = base;
    try {
      for (const seg of segments) dir = await dir.getDirectoryHandle(seg);
      for (const e of await listDirectory(dir)) {
        if (e.kind === "file") names.add(e.name.toLowerCase());
      }
    } catch {
      // Target folder does not exist yet; nothing to collide with.
    }
    return names;
  }

  /**
   * Copy the given rows into the target folder (created if needed), converting
   * lyrics to Markdown. Keeps going past per-song failures and reports them.
   */
  async bulkImportSongs(
    rows: BulkImportRow[],
    targetFolder: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ imported: BulkImportRow[]; failed: { row: BulkImportRow; error: string }[] }> {
    const source = this.bulkImportSource;
    if (!source) throw new Error("No bulk import source loaded");
    const segments = parseTargetSubfolder(targetFolder);
    if (!segments) throw new Error(`"${targetFolder}" is not a valid folder name.`);
    assertWritesAllowed();
    if (!(await ensurePermission(source.baseDir))) {
      throw new Error("Write permission is required to import songs.");
    }

    let dest = source.baseDir;
    for (const seg of segments) dest = await dest.getDirectoryHandle(seg, { create: true });
    log.info(`bulkImportSongs: importing ${rows.length} songs into "${segments.join("/") || dest.name}"`);

    const imported: BulkImportRow[] = [];
    const failed: { row: BulkImportRow; error: string }[] = [];
    for (const [i, row] of rows.entries()) {
      onProgress?.(i, rows.length);
      try {
        const names = bulkDestNames(row);
        const music = await readBinaryFile(source.sourceDir, row.audioName);
        await writeBinaryFile(dest, names.music, music);
        if (names.lyrics) {
          const lyricsBytes = row.lyricsName
            ? await readBinaryFile(source.sourceDir, row.lyricsName)
            : null;
          const md = bulkLyricsMarkdown(row.lyricsName, lyricsBytes, row.label, row.title);
          await writeTextFile(dest, names.lyrics, md);
        }
        imported.push(row);
      } catch (err) {
        log.warn(`bulkImportSongs: "${row.audioName}" failed:`, err);
        failed.push({ row, error: formatUnknownError(err) });
      }
    }
    onProgress?.(rows.length, rows.length);

    try {
      const merged = await loadAndMergeSongs(dest);
      await this.syncPlaylistFilenamesFromFolder(dest, merged);
    } catch (err) {
      log.warn("bulkImportSongs: could not refresh song list:", err);
    }
    this.state.emit(StateEvents.SONGS_LOADED);
    log.info(`bulkImportSongs: ${imported.length} imported, ${failed.length} failed`);
    return { imported, failed };
  }

  /** Close the Bulk Import tab and forget its source folder. */
  closeBulkImport(): void {
    this.bulkImportSource = null;
    this.state.closeTabByType(TabType.BulkImport);
  }
}

/** Payload of the Bulk Import tab. The tab view edits it in place so edits survive remounts. */
export interface BulkImportTabData {
  sourceName: string;
  /** CallerBuddyRoot-relative path of the playlist editor folder imports go under. */
  destFolderName: string;
  rows: BulkImportRow[];
  unused: string[];
  /** Subfolder of the editor folder to import into; "" is the editor folder itself. */
  targetFolder: string;
}

// ---------------------------------------------------------------------------
// Onboarding source abstraction
// ---------------------------------------------------------------------------

interface OnboardingSource {
  type: "zip" | "folder";
  /** Folder to write imported files into; captured before the onboard tab opens. */
  targetDir: FileSystemDirectoryHandle | null;
  readText: (path: string) => Promise<string>;
  readBinary: (path: string) => Promise<ArrayBuffer>;
}

/**
 * Describe where CallerBuddy expects a song's audio file (for error logs).
 * Uses playlistRelPath when set; otherwise root-relative dir + musicFile.
 */
async function describeSongAudioTarget(
  song: Song,
  dirHandle: FileSystemDirectoryHandle,
  rootHandle: FileSystemDirectoryHandle | null,
): Promise<{ displayPath: string; details: string }> {
  let rootRelDir = "";
  if (rootHandle) {
    try {
      const segments = await rootHandle.resolve(dirHandle);
      if (segments && segments.length > 0) {
        rootRelDir = segments.map(decodePathSegment).join("/");
      }
    } catch {
      /* resolve() may fail on some platforms */
    }
  }

  const displayPath =
    song.playlistRelPath ??
    (rootRelDir ? `${rootRelDir}/${song.musicFile}` : `${dirHandle.name}/${song.musicFile}`);

  const details = [
    `path="${displayPath}"`,
    `musicFile="${song.musicFile}"`,
    `dirHandle="${dirHandle.name}"`,
    song.playlistRelPath ? `playlistRelPath="${song.playlistRelPath}"` : null,
    rootRelDir ? `rootRelDir="${rootRelDir}"` : null,
    song.dirHandle ? "dirHandleSource=song" : "dirHandleSource=rootFallback",
  ]
    .filter(Boolean)
    .join(", ");

  return { displayPath, details };
}

/** Log a failed audio load with path context and on-disk hints (for phone debugging). */
async function logSongAudioLoadFailure(
  song: Song,
  dirHandle: FileSystemDirectoryHandle,
  rootHandle: FileSystemDirectoryHandle | null,
  err: unknown,
): Promise<void> {
  const { displayPath, details } = await describeSongAudioTarget(
    song,
    dirHandle,
    rootHandle,
  );
  log.error(`Failed to load audio for "${song.title}" at ${displayPath}:`, err);
  log.error(`Audio load context: ${details}`);

  if (!(err instanceof DOMException && err.name === "NotFoundError")) return;

  try {
    const entries = await listDirectory(dirHandle);
    const musicFiles = entries
      .filter((e) => e.kind === "file" && isMusicFile(e.name))
      .map((e) => e.name);
    log.error(
      `Directory "${dirHandle.name}" contains ${musicFiles.length} music file(s): ` +
        (musicFiles.length > 0 ? musicFiles.join(", ") : "(none)"),
    );

    if (song.label) {
      const sameLabel = musicFiles.filter((f) => f.startsWith(song.label + " - "));
      if (sameLabel.length > 0 && !sameLabel.includes(song.musicFile)) {
        log.error(
          `Stored musicFile "${song.musicFile}" not on disk; same label: ${sameLabel.join(", ")} ` +
            `(open this folder tab and wait for scan+merge to sync CallerBuddySongs.json)`,
        );
      }
    }
  } catch (listErr) {
    log.warn(`Could not list directory "${dirHandle.name}" for diagnosis:`, listErr);
  }
}

/**
 * Songs for CallerBuddyRoot-relative music paths, in order, with dirHandle and
 * playlistRelPath set. Loads CallerBuddySongs.json (or scans) once per folder.
 * Paths with no matching song are returned in `missing`.
 */
async function loadPlaylistSongs(
  rootHandle: FileSystemDirectoryHandle,
  paths: string[],
): Promise<{ songs: Song[]; missing: string[] }> {
  // Map from full relative path (lowercase) → Song with dirHandle attached.
  const songsByPath = new Map<string, Song>();
  const foldersToLoad = new Set<string>();

  for (const p of paths) {
    const slashIdx = p.lastIndexOf("/");
    foldersToLoad.add(slashIdx >= 0 ? p.substring(0, slashIdx) : "");
  }

  for (const folder of foldersToLoad) {
    try {
      const dirHandle = folder
        ? await resolveSubdir(rootHandle, folder)
        : rootHandle;
      let songs = await loadSongsJson(dirHandle);
      if (songs.length === 0) {
        songs = await scanDirectory(dirHandle);
      }
      for (const s of songs) {
        const fullPath = folder ? folder + "/" + s.musicFile : s.musicFile;
        s.dirHandle = dirHandle;
        songsByPath.set(fullPath.toLowerCase(), s);
      }
    } catch (err) {
      log.warn(`loadPlaylistSongs: could not load folder "${folder}":`, err);
    }
  }

  const songs: Song[] = [];
  const missing: string[] = [];
  for (const p of paths) {
    const song = songsByPath.get(p.toLowerCase());
    if (song) {
      songs.push({ ...song, playlistRelPath: p });
    } else {
      log.warn(`loadPlaylistSongs: song not found for path "${p}", skipping`);
      missing.push(p);
    }
  }
  return { songs, missing };
}

/** Walk a slash-separated relative path from a root directory handle. */
async function resolveSubdir(
  root: FileSystemDirectoryHandle,
  relativePath: string,
): Promise<FileSystemDirectoryHandle> {
  let dir = root;
  for (const part of relativePath.split("/")) {
    if (!part) continue;
    dir = await dir.getDirectoryHandle(part);
  }
  return dir;
}

/** True when `handle` is `folder` itself or nested anywhere inside it. */
async function isInsideFolder(
  folder: FileSystemDirectoryHandle,
  handle: FileSystemDirectoryHandle,
): Promise<boolean> {
  try {
    return (await folder.resolve(handle)) !== null;
  } catch {
    return false;
  }
}

/** Recursively list all file paths in a directory, relative to the root. */
async function listFilesRecursive(
  dir: FileSystemDirectoryHandle,
  prefix = "",
): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of dir.values()) {
    const entryPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === "file") {
      paths.push(entryPath);
    } else if (entry.kind === "directory") {
      const subDir = await dir.getDirectoryHandle(entry.name);
      paths.push(...(await listFilesRecursive(subDir, entryPath)));
    }
  }
  return paths;
}

/** Navigate a directory handle by a slash-separated path and return the File. */
async function getFileByPath(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<File> {
  const parts = path.split("/");
  let dir = root;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i]);
  }
  const fileHandle = await dir.getFileHandle(parts[parts.length - 1]);
  return fileHandle.getFile();
}

/** The one and only CallerBuddy instance. Imported by all modules that need it. */
export const callerBuddy = new CallerBuddy();
