/**
 * Centralized application state with event-based change notification.
 *
 * The CallerBuddy singleton (caller-buddy.ts) owns an AppState instance.
 * UI components subscribe to change events and re-render when state mutates.
 *
 * Design decision: EventTarget-based event bus (see BACKLOG.md).
 */

import type { Song } from "../models/song.js";
import type { Settings } from "../models/settings.js";
import { defaultSettings } from "../models/settings.js";
import { log } from "./logger.js";

// ---------------------------------------------------------------------------
// Tab model
// ---------------------------------------------------------------------------

export const TabType = {
  Welcome: "welcome",
  PlaylistEditor: "playlist-editor",
  PlaylistPlay: "playlist-play",
  SongPlay: "song-play",
  SongOnboard: "song-onboard",
  BulkImport: "bulk-import",
  SongHistory: "song-history",
  Help: "help",
} as const;

export type TabType = (typeof TabType)[keyof typeof TabType];

export interface TabInfo {
  id: string;
  type: TabType;
  title: string;
  closable: boolean;
  /** Tab-specific payload. For PlaylistEditor tabs, see EditorTabData. */
  data?: unknown;
}

/** Typed payload stored in TabInfo.data for PlaylistEditor tabs. */
export interface EditorTabData {
  dirHandle: FileSystemDirectoryHandle;
  folderName: string;
}

// ---------------------------------------------------------------------------
// Event names emitted by AppState
// ---------------------------------------------------------------------------

export const StateEvents = {
  /** Fires when any state changes (catch-all for UI refresh). */
  CHANGED: "state-changed",
  /** Fires when the CallerBuddyRoot handle changes. */
  ROOT_CHANGED: "root-changed",
  /** Fires when the song library is loaded or updated. */
  SONGS_LOADED: "songs-loaded",
  /** Fires when the playlist is modified. */
  PLAYLIST_CHANGED: "playlist-changed",
  /** Fires when a song's stored metadata was updated (e.g. volume or categories). */
  SONG_UPDATED: "song-updated",
  /**
   * Fires after a soft re-read of persisted JSON from disk (e.g. window focus
   * after cloud sync). Listeners should refresh from disk without assuming a
   * local write caused the change.
   */
  DISK_REFRESHED: "disk-refreshed",
  /** Fires when settings change. */
  SETTINGS_CHANGED: "settings-changed",
  /** Fires when a song starts playing. */
  SONG_PLAYING: "song-playing",
  /** Fires when a song finishes or is stopped. */
  SONG_ENDED: "song-ended",
} as const;

// ---------------------------------------------------------------------------
// AppState
// ---------------------------------------------------------------------------

let nextTabId = 1;

export class AppState extends EventTarget {
  rootHandle: FileSystemDirectoryHandle | null = null;

  playlist: Song[] = [];
  settings: Settings = defaultSettings();

  tabs: TabInfo[] = [];
  activeTabId = "";

  /** Tab IDs we can go "back" to (Ctrl+<). */
  private tabBackStack: string[] = [];
  /** Tab IDs we can go "forward" to (Ctrl+>). */
  private tabForwardStack: string[] = [];

  /** The song currently being played, or null. */
  currentSong: Song | null = null;

  /**
   * When true, the shell should offer to install optional demo songs into an
   * empty CallerBuddyRoot.
   */
  demoOfferPending = false;

  /**
   * Set right after demo songs are installed into the CallerBuddyRoot. The
   * root folder's PlaylistEditor claims this (sets it back to false) and
   * shows a one-time "getting started" hint the next time it renders.
   */
  playlistGettingStartedHintPending = false;

  /**
   * Transient user-facing error (e.g. audio failed to load). Not persisted.
   * Views render this as a banner and call {@link clearUserError} to dismiss.
   */
  userError = "";

  /**
   * Welcome-only line when the stored folder handle did not answer.
   * Not persisted. Empty when Reconnect is safe to offer.
   */
  folderOpenNotice = "";

  /**
   * Wall-clock ms when the last qualifying song play ended, or null if none yet.
   * Session-only (not persisted across reloads); survives Now Playing tab close/reopen.
   */
  lastSongEndedMs: number | null = null;

  /**
   * True when this device holds the write lock (its device name matches
   * `settings.writer`). False means read-only: nothing is written into CallerBuddyRoot.
   * Starts true so the welcome flow behaves as before a folder is opened.
   */
  isWriter = true;

  /** Lowercased CallerBuddyRoot-relative playlist keys (paths or musicFile). */
  private playedSongPaths = new Set<string>();

  /**
   * Snapshot from the last explicit Clear in the playlist editor (in-memory only).
   * Overwritten on each Clear; used for one-step Restore when the playlist is empty.
   */
  private clearedPlaylistBackup: Song[] = [];
  private clearedPlaylistPlayedPaths = new Set<string>();
  /**
   * Entry keys of the playlist produced by {@link replacePlaylistWithBackup}.
   * Undo is offered while the playlist still matches them.
   */
  private replacedPlaylistKeys: string | null = null;

  // -- Mutation helpers (fire events) ---------------------------------------

  emit(eventName: string): void {
    this.dispatchEvent(new Event(eventName));
    if (eventName !== StateEvents.CHANGED) {
      this.dispatchEvent(new Event(StateEvents.CHANGED));
    }
  }

  setRoot(handle: FileSystemDirectoryHandle): void {
    this.rootHandle = handle;
    this.emit(StateEvents.ROOT_CHANGED);
  }

  setIsWriter(isWriter: boolean): void {
    if (this.isWriter === isWriter) return;
    this.isWriter = isWriter;
    this.emit(StateEvents.CHANGED);
  }

  setDemoOfferPending(pending: boolean): void {
    if (this.demoOfferPending === pending) return;
    this.demoOfferPending = pending;
    this.emit(StateEvents.CHANGED);
  }

  setPlaylistGettingStartedHintPending(pending: boolean): void {
    if (this.playlistGettingStartedHintPending === pending) return;
    this.playlistGettingStartedHintPending = pending;
    this.emit(StateEvents.CHANGED);
  }

  setUserError(message: string): void {
    this.userError = message;
    this.emit(StateEvents.CHANGED);
  }

  setFolderOpenNotice(message: string): void {
    if (this.folderOpenNotice === message) return;
    this.folderOpenNotice = message;
    this.emit(StateEvents.CHANGED);
  }

  clearUserError(): void {
    if (!this.userError) return;
    this.userError = "";
    this.emit(StateEvents.CHANGED);
  }

  /** Update closable on all PlaylistEditor tabs based on current root. Call after setRoot. */
  async updateEditorTabsClosable(): Promise<void> {
    const next: TabInfo[] = [];
    for (const tab of this.tabs) {
      if (tab.type !== TabType.PlaylistEditor) {
        next.push(tab);
        continue;
      }
      const data = tab.data as EditorTabData | undefined;
      if (!data?.dirHandle) {
        next.push(tab);
        continue;
      }
      const closable = !(await this.isRootHandle(data.dirHandle));
      next.push(closable === tab.closable ? tab : { ...tab, closable });
    }
    this.setTabs(next);
    this.emit(StateEvents.CHANGED);
  }

  setSettings(settings: Settings): void {
    this.settings = settings;
    this.emit(StateEvents.SETTINGS_CHANGED);
  }

  // -- Playlist manipulation ------------------------------------------------

  private isInPlaylist(song: Song): boolean {
    const incomingKey = (song.playlistRelPath ?? "").toLowerCase();
    if (incomingKey) {
      return this.playlist.some(
        (s) => (s.playlistRelPath ?? "").toLowerCase() === incomingKey,
      );
    }
    return this.playlist.some((s) => s.musicFile === song.musicFile);
  }

  private playlistEntryKey(song: Song): string {
    return (song.playlistRelPath ?? song.musicFile).toLowerCase();
  }

  /** Whether this playlist row is marked played (Now Playing checkbox). */
  isPlaylistEntryPlayed(song: Song): boolean {
    return this.playedSongPaths.has(this.playlistEntryKey(song));
  }

  /**
   * Restore played checkboxes from settings (CallerBuddyRoot-relative paths,
   * lowercased internally). Call after assigning `playlist`.
   */
  hydratePlayedPlaylistFromPaths(canonicalPaths: string[]): void {
    this.playedSongPaths = new Set(canonicalPaths.map((p) => p.toLowerCase()));
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  addToPlaylist(song: Song): void {
    if (this.isInPlaylist(song)) return;
    this.playlist.push(song);
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  insertAtStartOfPlaylist(song: Song): void {
    if (this.isInPlaylist(song)) return;
    this.playlist.unshift(song);
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  insertInPlaylist(song: Song, index: number): void {
    if (this.isInPlaylist(song)) return;
    const clamped = Math.max(0, Math.min(index, this.playlist.length));
    this.playlist.splice(clamped, 0, song);
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  removeFromPlaylist(index: number): void {
    if (index >= 0 && index < this.playlist.length) {
      this.playlist.splice(index, 1);
      this.emit(StateEvents.PLAYLIST_CHANGED);
    }
  }

  /**
   * Remove every playlist row that matches the given song identity
   * ({@link playlistEntryKey}) and clear its played mark.
   */
  removeSongOccurrencesFromPlaylist(song: Song): void {
    const targetKey = this.playlistEntryKey(song);
    const before = this.playlist.length;
    this.playlist = this.playlist.filter(
      (s) => this.playlistEntryKey(s) !== targetKey,
    );
    if (this.playlist.length === before) return;
    this.playedSongPaths.delete(targetKey);
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  /**
   * Remove every playlist row (and played mark) whose root-relative path is
   * inside the folder `folderRelPath` (e.g. "Singing/Old"), at any depth.
   */
  removePlaylistEntriesUnderFolder(folderRelPath: string): void {
    const prefix = folderRelPath.toLowerCase().replace(/\/+$/, "") + "/";
    const before = this.playlist.length;
    this.playlist = this.playlist.filter((s) => !this.playlistEntryKey(s).startsWith(prefix));
    for (const key of [...this.playedSongPaths]) {
      if (key.startsWith(prefix)) this.playedSongPaths.delete(key);
    }
    if (this.playlist.length !== before) this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  /**
   * Replace playlist rows (and played marks) that match `oldSong` with `newSong`.
   */
  replaceSongInPlaylist(oldSong: Song, newSong: Song): void {
    const oldKey = this.playlistEntryKey(oldSong);
    const newKey = this.playlistEntryKey(newSong);
    let changed = false;
    this.playlist = this.playlist.map((s) => {
      if (this.playlistEntryKey(s) !== oldKey) return s;
      changed = true;
      return {
        ...newSong,
        dirHandle: newSong.dirHandle ?? s.dirHandle,
      };
    });
    if (this.playedSongPaths.has(oldKey)) {
      this.playedSongPaths.delete(oldKey);
      this.playedSongPaths.add(newKey);
      changed = true;
    }
    if (changed) this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  moveInPlaylist(fromIndex: number, toIndex: number): void {
    if (
      fromIndex < 0 ||
      fromIndex >= this.playlist.length ||
      toIndex < 0 ||
      toIndex >= this.playlist.length
    ) {
      return;
    }
    const [item] = this.playlist.splice(fromIndex, 1);
    this.playlist.splice(toIndex, 0, item);
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  clearPlaylist(): void {
    this.playlist = [];
    this.playedSongPaths.clear();
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  /** True when the editor can offer Undo after a Reset. */
  hasClearedPlaylistBackup(): boolean {
    return this.clearedPlaylistBackup.length > 0;
  }

  /** Save the current playlist, then clear (overwrites any prior backup). */
  clearPlaylistWithBackup(): void {
    if (this.playlist.length === 0) return;
    this.clearedPlaylistBackup = [...this.playlist];
    this.clearedPlaylistPlayedPaths = new Set(this.playedSongPaths);
    this.replacedPlaylistKeys = null;
    this.clearPlaylist();
  }

  /**
   * Replace the playlist (e.g. from a saved playlist file) with no played marks.
   * A non-empty current playlist is backed up so Undo can bring it back.
   */
  replacePlaylistWithBackup(songs: Song[]): void {
    const backedUp = this.playlist.length > 0;
    if (backedUp) {
      this.clearedPlaylistBackup = [...this.playlist];
      this.clearedPlaylistPlayedPaths = new Set(this.playedSongPaths);
    }
    this.playlist = [...songs];
    this.playedSongPaths = new Set();
    this.replacedPlaylistKeys =
      backedUp && this.playlist.length > 0 ? this.playlistSignature() : null;
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  /** True when Undo should put back the playlist that {@link replacePlaylistWithBackup} replaced. */
  canUndoPlaylistReplace(): boolean {
    return (
      this.replacedPlaylistKeys !== null &&
      this.clearedPlaylistBackup.length > 0 &&
      this.replacedPlaylistKeys === this.playlistSignature()
    );
  }

  private playlistSignature(): string {
    return this.playlist.map((s) => this.playlistEntryKey(s)).join("\n");
  }

  /** Restore the playlist saved by {@link clearPlaylistWithBackup} or {@link replacePlaylistWithBackup}. */
  restoreClearedPlaylist(): void {
    if (this.clearedPlaylistBackup.length === 0) return;
    this.playlist = [...this.clearedPlaylistBackup];
    this.playedSongPaths = new Set(this.clearedPlaylistPlayedPaths);
    this.replacedPlaylistKeys = null;
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  /** Mark a playlist row as played (after it was performed in the player). */
  markSongPlayed(song: Song): void {
    this.playedSongPaths.add(this.playlistEntryKey(song));
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  /** Set Now Playing checkbox for a playlist row. */
  setSongPlayed(song: Song, played: boolean): void {
    const key = this.playlistEntryKey(song);
    if (played) {
      this.playedSongPaths.add(key);
    } else {
      this.playedSongPaths.delete(key);
    }
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  /** @internal Lowercased keys for persist; prefer {@link isPlaylistEntryPlayed}. */
  getPlayedSongPaths(): ReadonlySet<string> {
    return this.playedSongPaths;
  }

  /** Reset the 'has played' bits for all songs in the Now Playing playlist. */
  resetPlayedSongs(): void {
    this.playedSongPaths.clear();
    this.emit(StateEvents.PLAYLIST_CHANGED);
  }

  // -- Tab management -------------------------------------------------------
  //
  // Contract: `tabs` is the single source of truth for which UI surfaces exist.
  // Views are mounted from that list (PlaylistPlay is keep-alive while its tab
  // exists; other types mount only when active). Closing a surface MUST go
  // through closeTab / closeTabByType so the tab and its view die together.
  //
  // Lit binds `.tabs` by reference. Mutating the array in place (push/splice)
  // while leaving `activeTabId` unchanged makes the tab bar skip re-render —
  // classic ghost-tab bug when closing an inactive tab. Every mutation below
  // therefore assigns a new `tabs` array (and new TabInfo objects when fields
  // change).

  /** Replace the tab list with a new array reference and notify listeners. */
  private setTabs(next: TabInfo[]): void {
    this.tabs = next;
  }

  openTab(type: TabType, title: string, closable = true, data?: unknown): string {
    const id = `tab-${nextTabId++}`;
    this.setTabs([...this.tabs, { id, type, title, closable, data }]);
    if (this.activeTabId) {
      this.tabBackStack.push(this.activeTabId);
      this.tabForwardStack = [];
    }
    this.activeTabId = id;
    this.emit(StateEvents.CHANGED);
    return id;
  }

  /** Open a singleton tab (only one of its type). Returns the existing or new id. */
  openSingletonTab(type: TabType, title: string, closable = true, data?: unknown): string {
    // Bump sectionNavToken so Help re-scrolls even when sectionId is unchanged.
    if (
      type === TabType.Help &&
      data !== null &&
      typeof data === "object" &&
      "sectionId" in (data as Record<string, unknown>)
    ) {
      data = {
        ...(data as Record<string, unknown>),
        sectionNavToken: Date.now(),
      };
    }
    const existing = this.tabs.find((t) => t.type === type);
    if (existing) {
      if (this.activeTabId && this.activeTabId !== existing.id) {
        this.tabBackStack.push(this.activeTabId);
        this.tabForwardStack = [];
      }
      this.activeTabId = existing.id;
      if (data !== undefined) {
        this.setTabs(
          this.tabs.map((t) => (t.id === existing.id ? { ...t, data } : t)),
        );
      }
      this.emit(StateEvents.CHANGED);
      return existing.id;
    }
    return this.openTab(type, title, closable, data);
  }

  activateTab(id: string): void {
    if (!this.tabs.some((t) => t.id === id)) return;
    if (this.activeTabId && this.activeTabId !== id) {
      this.tabBackStack.push(this.activeTabId);
      this.tabForwardStack = [];
    }
    this.activeTabId = id;
    this.emit(StateEvents.CHANGED);
  }

  /** Go to previously visited tab (Ctrl+<). Returns true if navigated. */
  goBack(): boolean {
    if (this.tabBackStack.length === 0) return false;
    if (this.activeTabId) this.tabForwardStack.push(this.activeTabId);
    const target = this.tabBackStack.pop()!;
    this.activeTabId = this.tabs.some((t) => t.id === target) ? target : "";
    this.emit(StateEvents.CHANGED);
    return true;
  }

  /** Undo back, go to forward tab (Ctrl+>). Returns true if navigated. */
  goForward(): boolean {
    if (this.tabForwardStack.length === 0) return false;
    if (this.activeTabId) this.tabBackStack.push(this.activeTabId);
    const target = this.tabForwardStack.pop()!;
    this.activeTabId = this.tabs.some((t) => t.id === target) ? target : "";
    this.emit(StateEvents.CHANGED);
    return true;
  }

  /** Tab id goBack() would switch to, or null if the stack is empty. */
  peekBackTarget(): string | null {
    if (this.tabBackStack.length === 0) return null;
    return this.tabBackStack[this.tabBackStack.length - 1] ?? null;
  }

  /** Tab id goForward() would switch to, or null if the stack is empty. */
  peekForwardTarget(): string | null {
    if (this.tabForwardStack.length === 0) return null;
    return this.tabForwardStack[this.tabForwardStack.length - 1] ?? null;
  }

  /**
   * Remove a tab. Idempotent for unknown ids.
   * Non-closable tabs are left alone unless `force` is true (used to dismiss
   * Welcome after the root playlist editor is open).
   * Always assigns a new `tabs` array so Lit-bound tab UI stays in sync even
   * when the closed tab was not active.
   */
  closeTab(id: string, opts?: { force?: boolean }): void {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const tab = this.tabs[idx];
    if (!tab.closable && !opts?.force) return;
    this.setTabs(this.tabs.filter((t) => t.id !== id));
    this.tabBackStack = this.tabBackStack.filter((tid) => tid !== id);
    this.tabForwardStack = this.tabForwardStack.filter((tid) => tid !== id);
    if (this.activeTabId === id) {
      const newIdx = Math.min(idx, this.tabs.length - 1);
      this.activeTabId = newIdx >= 0 ? this.tabs[newIdx].id : "";
    }
    this.emit(StateEvents.CHANGED);
  }

  /** Close the first tab of the given type, if present (and closable, unless forced). */
  closeTabByType(type: TabType, opts?: { force?: boolean }): void {
    const tab = this.tabs.find((t) => t.type === type);
    if (tab) this.closeTab(tab.id, opts);
  }

  getActiveTab(): TabInfo | undefined {
    return this.tabs.find((t) => t.id === this.activeTabId);
  }

  /**
   * Folder to write an imported song into, or null if the active window is
   * not a playlist editor. Import menu items are disabled in that case.
   */
  importTargetDir(): FileSystemDirectoryHandle | null {
    const activeTab = this.getActiveTab();
    if (activeTab?.type !== TabType.PlaylistEditor) return null;
    const data = activeTab.data as EditorTabData | undefined;
    return data?.dirHandle ?? null;
  }

  /** True if the tab is a PlaylistEditor for the CallerBuddyRoot folder. */
  async isRootEditorTab(id: string): Promise<boolean> {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab || tab.type !== TabType.PlaylistEditor) return false;
    const data = tab.data as EditorTabData | undefined;
    if (!data?.dirHandle) return false;
    return this.isRootHandle(data.dirHandle);
  }

  private async isRootHandle(handle: FileSystemDirectoryHandle): Promise<boolean> {
    const root = this.rootHandle;
    if (!root) return false;
    try {
      return await handle.isSameEntry(root);
    } catch {
      return handle.name === root.name;
    }
  }

  /**
   * Find an existing PlaylistEditor tab whose dirHandle matches the given one.
   * Uses isSameEntry() for reliable comparison (supported in Chrome/Edge).
   * Returns the tab if found, undefined otherwise.
   */
  async findEditorTabByHandle(
    dirHandle: FileSystemDirectoryHandle,
  ): Promise<TabInfo | undefined> {
    for (const tab of this.tabs) {
      if (tab.type !== TabType.PlaylistEditor) continue;
      const data = tab.data as EditorTabData | undefined;
      if (!data?.dirHandle) continue;
      try {
        if (await data.dirHandle.isSameEntry(dirHandle)) {
          return tab;
        }
      } catch {
        log.debug("findEditorTabByHandle: isSameEntry failed, falling back to name comparison");
        if (data.dirHandle.name === dirHandle.name) {
          return tab;
        }
      }
    }
    return undefined;
  }

  /**
   * Open a playlist editor tab for a folder, preventing duplicates.
   * If a tab for the same folder already exists, activates it instead.
   * Returns the tab ID.
   */
  async openEditorTab(
    dirHandle: FileSystemDirectoryHandle,
    folderName: string,
  ): Promise<string> {
    const existing = await this.findEditorTabByHandle(dirHandle);
    if (existing) {
      if (this.activeTabId && this.activeTabId !== existing.id) {
        this.tabBackStack.push(this.activeTabId);
        this.tabForwardStack = [];
      }
      this.activeTabId = existing.id;
      this.emit(StateEvents.CHANGED);
      return existing.id;
    }
    const data: EditorTabData = { dirHandle, folderName };
    const closable = !(await this.isRootHandle(dirHandle));
    return this.openTab(TabType.PlaylistEditor, folderName, closable, data);
  }

  // -- Song playing state ---------------------------------------------------

  setCurrentSong(song: Song | null): void {
    this.currentSong = song;
    if (song) {
      this.emit(StateEvents.SONG_PLAYING);
    } else {
      this.emit(StateEvents.SONG_ENDED);
    }
  }

  /** Record when a qualifying song play ended (HH:MM source for Now Playing). */
  setLastSongEndedMs(ms: number): void {
    this.lastSongEndedMs = ms;
    this.emit(StateEvents.CHANGED);
  }
}
