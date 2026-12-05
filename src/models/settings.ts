/**
 * Application settings. Shared fields ({@link SHARED_SETTING_KEYS}) persist to
 * CallerBuddySettings.json in CallerBuddyRoot; the rest persist per device in
 * localStorage (see device-state.ts).
 * See CallerBuddySpec.md for descriptions of user-configurable values.
 */

/** Canonical default for break timer duration (minutes). Used by defaultSettings() and UI fallbacks. */
export const DEFAULT_BREAK_TIMER_MINUTES = 5;

/** Default width in px for the playlist panel (shared by editor and play views). */
export const DEFAULT_PLAYLIST_PANEL_WIDTH = 280;

/** Default height in px for the playlist panel in portrait (editor only). */
export const DEFAULT_PLAYLIST_PANEL_HEIGHT = 240;

/** Default lyrics body scale on desktop/wide layout (~viewport &gt; 700px). */
export const DEFAULT_LYRICS_FONT_SCALE_DESKTOP = 1;

/** Default lyrics body scale on phone/narrow layout (≤700px). */
export const DEFAULT_LYRICS_FONT_SCALE_PHONE = 0.85;

/** Min/max lyrics scale multiplier (matches `--cb-lyrics-font-size` clamp). */
export const LYRICS_FONT_SCALE_MIN = 0.5;
export const LYRICS_FONT_SCALE_MAX = 2.5;

/** Sortable columns in the Playlist Editor song table. */
export type PlaylistEditorSortField =
  | "title"
  | "label"
  | "categories"
  | "rank"
  | "orderAdded"
  | "lastUsedDays"
  | "playedDisplay"
  | "type";

export type PlaylistEditorSortDir = "asc" | "desc";

export interface PlaylistEditorSortKey {
  field: PlaylistEditorSortField;
  dir: PlaylistEditorSortDir;
}

/**
 * Playlist Editor song-browser filters and multi-key sort.
 * Persisted so text/rank filters and column order survive restart.
 */
export interface PlaylistEditorViewSettings {
  filterText: string;
  rankFilterInput: string;
  /** When true, rank filter uses ≥ threshold; when false, uses <. */
  rankCompareGte: boolean;
  sortKeys: PlaylistEditorSortKey[];
}

const PLAYLIST_EDITOR_SORT_FIELDS: ReadonlySet<string> = new Set([
  "title",
  "label",
  "categories",
  "rank",
  "orderAdded",
  "lastUsedDays",
  "playedDisplay",
  "type",
]);

/** Default Playlist Editor sort: Rank (desc), then Title (asc). */
export const DEFAULT_PLAYLIST_EDITOR_SORT_KEYS: readonly PlaylistEditorSortKey[] = [
  { field: "rank", dir: "desc" },
  { field: "title", dir: "asc" },
];

/** Returns a fresh default Playlist Editor view (filters cleared, default sort). */
export function defaultPlaylistEditorView(): PlaylistEditorViewSettings {
  return {
    filterText: "",
    rankFilterInput: "",
    rankCompareGte: true,
    sortKeys: DEFAULT_PLAYLIST_EDITOR_SORT_KEYS.map((k) => ({ ...k })),
  };
}

function normalizePlaylistEditorSortKeys(raw: unknown): PlaylistEditorSortKey[] {
  const defaults = defaultPlaylistEditorView().sortKeys;
  if (!Array.isArray(raw) || raw.length === 0) return defaults;
  const out: PlaylistEditorSortKey[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const field = obj["field"];
    const dir = obj["dir"];
    if (typeof field !== "string" || !PLAYLIST_EDITOR_SORT_FIELDS.has(field)) continue;
    if (dir !== "asc" && dir !== "desc") continue;
    out.push({ field: field as PlaylistEditorSortField, dir });
  }
  return out.length > 0 ? out : defaults;
}

/** Validate and normalize a Playlist Editor view blob from settings JSON. */
export function normalizePlaylistEditorView(raw: unknown): PlaylistEditorViewSettings {
  const defaults = defaultPlaylistEditorView();
  if (typeof raw !== "object" || raw === null) return defaults;
  const obj = raw as Record<string, unknown>;
  return {
    filterText: typeof obj["filterText"] === "string" ? obj["filterText"] : defaults.filterText,
    rankFilterInput:
      typeof obj["rankFilterInput"] === "string"
        ? obj["rankFilterInput"]
        : defaults.rankFilterInput,
    rankCompareGte:
      typeof obj["rankCompareGte"] === "boolean"
        ? obj["rankCompareGte"]
        : defaults.rankCompareGte,
    sortKeys: normalizePlaylistEditorSortKeys(obj["sortKeys"]),
  };
}

export interface Settings {
  /** Break timer default duration in minutes (decimal allowed). Default 5. */
  breakTimerMinutes: number;
  /** Patter timer default duration in minutes. Default 5. */
  patterTimerMinutes: number;
  /** Width in px of the playlist panel (resizable). Default 280. */
  playlistPanelWidth: number;
  /** Height in px of the playlist panel when stacked vertically (portrait). Default 240. */
  playlistPanelHeight: number;
  /** Relative musicFile paths for the persisted playlist (from CallerBuddyRoot). */
  playlistPaths: string[];
  /**
   * Subset of playlistPaths (same strings) for songs marked "played" in Now Playing.
   * Persisted so checkbox state survives restart.
   */
  playlistPlayedPaths: string[];
  /**
   * Lyrics body font scale in the player (0.7–1.3). Used when the layout is
   * wide (viewport &gt; ~700px). Persisted in CallerBuddySettings.json.
   */
  lyricsFontScaleDesktop: number;
  /**
   * Lyrics body font scale for narrow/phone-style layout (≤ ~700px).
   * Separate from desktop so each mode keeps its own preference.
   */
  lyricsFontScalePhone: number;
  /** Playlist Editor text/rank filters and song-table sort keys. */
  playlistEditorView: PlaylistEditorViewSettings;
  /**
   * Name of the device allowed to write into CallerBuddyRoot. Empty means no
   * writer yet (the next device to open the folder claims it).
   */
  writer: string;
}

/** Settings stored in CallerBuddySettings.json and shared by every device. */
export const SHARED_SETTING_KEYS = [
  "breakTimerMinutes",
  "patterTimerMinutes",
  "writer",
] as const satisfies readonly (keyof Settings)[];

/** Settings stored per device (localStorage); never written to the shared file. */
export const DEVICE_SETTING_KEYS = [
  "playlistPanelWidth",
  "playlistPanelHeight",
  "playlistPaths",
  "playlistPlayedPaths",
  "lyricsFontScaleDesktop",
  "lyricsFontScalePhone",
  "playlistEditorView",
] as const satisfies readonly (keyof Settings)[];

export type SettingsSubset<K extends readonly (keyof Settings)[]> = Partial<
  Pick<Settings, K[number]>
>;

/** Copy only `keys` that are present in `src`. */
export function pickSettings<K extends readonly (keyof Settings)[]>(
  src: Partial<Settings>,
  keys: K,
): SettingsSubset<K> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (k in src) out[k] = src[k];
  }
  return out as SettingsSubset<K>;
}

/** Device name used when the first device claims the write lock without a name. */
export const DEFAULT_WRITER_NAME = "Primary";

/** How the last read of CallerBuddySettings.json went. */
export type SettingsFileStatus = "missing" | "unreadable" | "ok";

/**
 * Decide whether this device is the writer.
 * - Unreadable file: read-only, never claim (a transient Drive failure must not
 *   overwrite the shared file).
 * - Missing file or empty `writer`: claim, as `deviceName` or {@link DEFAULT_WRITER_NAME}.
 * - Otherwise: writer only when `deviceName` matches `writer`.
 */
export function decideWriter(
  status: SettingsFileStatus,
  writer: string,
  deviceName: string,
): { isWriter: boolean; claimAs: string | null } {
  if (status === "unreadable") return { isWriter: false, claimAs: null };
  const name = deviceName.trim();
  const current = status === "missing" ? "" : writer.trim();
  if (!current) return { isWriter: true, claimAs: name || DEFAULT_WRITER_NAME };
  return { isWriter: name !== "" && name === current, claimAs: null };
}

/** Split a settings patch into the shared-file part and the per-device part. */
export function splitSettingsPatch(patch: Partial<Settings>): {
  shared: SettingsSubset<typeof SHARED_SETTING_KEYS>;
  device: SettingsSubset<typeof DEVICE_SETTING_KEYS>;
} {
  return {
    shared: pickSettings(patch, SHARED_SETTING_KEYS),
    device: pickSettings(patch, DEVICE_SETTING_KEYS),
  };
}

/** Returns a Settings object populated with default values. */
export function defaultSettings(): Settings {
  return {
    breakTimerMinutes: DEFAULT_BREAK_TIMER_MINUTES,
    patterTimerMinutes: 6,
    playlistPanelWidth: DEFAULT_PLAYLIST_PANEL_WIDTH,
    playlistPanelHeight: DEFAULT_PLAYLIST_PANEL_HEIGHT,
    playlistPaths: [],
    playlistPlayedPaths: [],
    lyricsFontScaleDesktop: DEFAULT_LYRICS_FONT_SCALE_DESKTOP,
    lyricsFontScalePhone: DEFAULT_LYRICS_FONT_SCALE_PHONE,
    playlistEditorView: defaultPlaylistEditorView(),
    writer: "",
  };
}

/**
 * Validate and normalize a parsed JSON value into a Settings object.
 * Unknown or malformed fields fall back to defaults.
 */
export function normalizeSettings(raw: unknown): Settings {
  const defaults = defaultSettings();
  if (typeof raw !== "object" || raw === null) return defaults;
  const obj = raw as Record<string, unknown>;

  function pickNum(key: string, fallback: number, min?: number, max?: number): number {
    const v = obj[key];
    if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
    if (min !== undefined && v < min) return fallback;
    if (max !== undefined && v > max) return fallback;
    return v;
  }

  const rawPaths = obj["playlistPaths"];
  const playlistPaths: string[] = [];
  if (Array.isArray(rawPaths)) {
    for (const p of rawPaths) {
      if (typeof p === "string" && p) playlistPaths.push(p);
    }
  }

  const rawPlayed = obj["playlistPlayedPaths"];
  const playlistPlayedPaths: string[] = [];
  if (Array.isArray(rawPlayed)) {
    for (const p of rawPlayed) {
      if (typeof p === "string" && p) playlistPlayedPaths.push(p);
    }
  }

  return {
    breakTimerMinutes: pickNum("breakTimerMinutes", defaults.breakTimerMinutes, 0, 60),
    patterTimerMinutes: pickNum("patterTimerMinutes", defaults.patterTimerMinutes, 0.5, 15),
    playlistPanelWidth: pickNum("playlistPanelWidth", defaults.playlistPanelWidth, 100, 1000),
    playlistPanelHeight: pickNum(
      "playlistPanelHeight",
      defaults.playlistPanelHeight,
      100,
      2000,
    ),
    playlistPaths,
    playlistPlayedPaths,
    lyricsFontScaleDesktop: pickNum(
      "lyricsFontScaleDesktop",
      defaults.lyricsFontScaleDesktop,
      LYRICS_FONT_SCALE_MIN,
      LYRICS_FONT_SCALE_MAX,
    ),
    lyricsFontScalePhone: pickNum(
      "lyricsFontScalePhone",
      defaults.lyricsFontScalePhone,
      LYRICS_FONT_SCALE_MIN,
      LYRICS_FONT_SCALE_MAX,
    ),
    playlistEditorView: normalizePlaylistEditorView(obj["playlistEditorView"]),
    writer: typeof obj["writer"] === "string" ? obj["writer"].trim() : defaults.writer,
  };
}
