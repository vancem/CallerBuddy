/**
 * Basic E2E tests for CallerBuddy.
 *
 * These cover the core happy path: app startup, folder selection, playlist
 * building, and brief song playback. The File System Access API is fully
 * mocked in-browser via addInitScript so no real files are needed.
 */

import { test, expect, type Page } from "@playwright/test";

// ---------------------------------------------------------------------------
// Mock File System Access API — injected into the page before app scripts run
// ---------------------------------------------------------------------------

/**
 * Sets up an in-memory mock of the File System Access API with 3 test songs:
 *   - SQD 101 - Sunny Side Singing (singing call, has lyrics)
 *   - RYL 202 - Mountain Morning   (singing call, has lyrics)
 *   - PTR 301 - Steady Groove Patter (patter, no lyrics)
 *
 * Audio files are 1-second sine-wave WAVs generated on the fly.
 */
function setupMockFileSystem(opts?: { missingAudio?: boolean; withSubfolders?: boolean }) {
  function generateWav(durationSec: number, freq: number): ArrayBuffer {
    const sampleRate = 44100;
    const numSamples = Math.floor(durationSec * sampleRate);
    const dataSize = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    function writeStr(offset: number, str: string) {
      for (let i = 0; i < str.length; i++)
        view.setUint8(offset + i, str.charCodeAt(i));
    }

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataSize, true);

    for (let i = 0; i < numSamples; i++) {
      const sample = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.3;
      view.setInt16(44 + i * 2, Math.floor(sample * 32767), true);
    }
    return buffer;
  }

  const lyricsMd = `# Sunny Side Singing
_(SQD 101)_

## Figure
**Heads** promenade halfway\\
Swing and promenade\\
`;

  const MISSING_AUDIO = "BAD 404 - Missing Audio.wav";
  const files = new Map<string, ArrayBuffer | string>();
  files.set("SQD 101 - Sunny Side Singing.wav", generateWav(1, 440));
  files.set("SQD 101 - Sunny Side Singing.md", lyricsMd);
  files.set("RYL 202 - Mountain Morning.wav", generateWav(1, 523));
  files.set("RYL 202 - Mountain Morning.md", lyricsMd);
  files.set("PTR 301 - Steady Groove Patter.wav", generateWav(1, 330));
  if (opts?.missingAudio) {
    files.set(MISSING_AUDIO, generateWav(1, 100));
  }

  function createMockFileHandle(
    filename: string,
    fileMap: Map<string, ArrayBuffer | string>,
  ) {
    return {
      name: filename,
      kind: "file" as const,
      async getFile() {
        if (opts?.missingAudio && filename === MISSING_AUDIO) {
          throw new DOMException(`File not found: ${filename}`, "NotFoundError");
        }
        const content = fileMap.get(filename);
        if (content instanceof ArrayBuffer) {
          return new File([content], filename);
        }
        return new File([content ?? ""], filename);
      },
      async createWritable(options?: { keepExistingData?: boolean }) {
        const existing = fileMap.get(filename);
        let data =
          options?.keepExistingData && typeof existing === "string" ? existing : "";
        let pos = data.length;
        return {
          async seek(position: number) {
            pos = position;
          },
          async write(chunk: unknown) {
            if (typeof chunk !== "string") {
              data += chunk as string;
              pos = data.length;
              return;
            }
            data = data.slice(0, pos) + chunk + data.slice(pos + chunk.length);
            pos += chunk.length;
          },
          async close() {
            fileMap.set(filename, data);
          },
        };
      },
    };
  }

  type MockDir = any;

  function createMockDirHandle(
    dirName: string,
    fileMap: Map<string, ArrayBuffer | string>,
    subdirs = new Map<string, MockDir>(),
  ) {
    const dir = {
      name: dirName,
      kind: "directory" as const,

      async queryPermission() {
        return "granted";
      },
      async requestPermission() {
        return "granted";
      },
      async isSameEntry(other: { name: string }) {
        return other.name === dirName;
      },

      async *values() {
        for (const [name] of fileMap) {
          yield { name, kind: "file" as const };
        }
        for (const [name] of subdirs) {
          yield { name, kind: "directory" as const };
        }
      },

      async getFileHandle(
        filename: string,
        options?: { create?: boolean },
      ) {
        if (fileMap.has(filename) || options?.create) {
          return createMockFileHandle(filename, fileMap);
        }
        throw new DOMException(
          `File not found: ${filename}`,
          "NotFoundError",
        );
      },

      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        let sub = subdirs.get(name);
        if (!sub && options?.create) {
          sub = createMockDirHandle(name, new Map());
          subdirs.set(name, sub);
        }
        if (!sub) throw new DOMException("Not found", "NotFoundError");
        return sub;
      },

      async removeEntry(name: string, options?: { recursive?: boolean }) {
        if (fileMap.delete(name)) return;
        const sub = subdirs.get(name);
        if (!sub) throw new DOMException("Not found", "NotFoundError");
        if (!options?.recursive && (await sub.values().next()).done === false) {
          throw new DOMException("Not empty", "InvalidModificationError");
        }
        subdirs.delete(name);
      },

      async resolve(other: unknown): Promise<string[] | null> {
        if (other === dir) return [];
        for (const [name, sub] of subdirs) {
          const inner = await sub.resolve(other);
          if (inner) return [name, ...inner];
        }
        return null;
      },
    };
    return dir;
  }

  const rootSubdirs = new Map<string, MockDir>();
  if (opts?.withSubfolders) {
    const deepFiles = new Map<string, ArrayBuffer | string>();
    deepFiles.set("DEP 1 - Deep Song.wav", generateWav(1, 300));
    const oldFiles = new Map<string, ArrayBuffer | string>();
    oldFiles.set("OLD 1 - Moved Song.wav", generateWav(1, 350));
    oldFiles.set("OLD 1 - Moved Song.md", lyricsMd);
    // Same name as a root song, so Move all songs must skip it.
    oldFiles.set("RYL 202 - Mountain Morning.wav", generateWav(1, 360));
    rootSubdirs.set(
      "Old",
      createMockDirHandle("Old", oldFiles, new Map([["Deep", createMockDirHandle("Deep", deepFiles)]])),
    );
  }
  const mockHandle = createMockDirHandle("TestFolder", files, rootSubdirs);

  const importFiles = new Map<string, ArrayBuffer | string>();
  importFiles.set("C4 100 - Import Test.wav", generateWav(1, 392));
  importFiles.set(
    "C4 100 - Import Test.md",
    `# Import Test
_(C4 100)_
`,
  );
  importFiles.set("Cover.jpg", "not an image");
  const importHandle = createMockDirHandle("ImportTestFolder", importFiles);

  (window as any).showDirectoryPicker = (options?: { id?: string }) => {
    if (options?.id === "callerbuddy-import") {
      return Promise.resolve(importHandle);
    }
    return Promise.resolve(mockHandle);
  };
}

/**
 * Mocks an *empty* CallerBuddyRoot (no files/subfolders), which triggers the
 * "Add demo songs?" offer after the folder is chosen.
 */
function setupEmptyMockFileSystem() {
  const files = new Map<string, ArrayBuffer | string>();

  function createMockFileHandle(
    filename: string,
    fileMap: Map<string, ArrayBuffer | string>,
  ) {
    return {
      name: filename,
      kind: "file" as const,
      async getFile() {
        return new File([fileMap.get(filename) ?? ""], filename);
      },
      async createWritable(options?: { keepExistingData?: boolean }) {
        const existing = fileMap.get(filename);
        let data =
          options?.keepExistingData && typeof existing === "string" ? existing : "";
        let pos = data.length;
        return {
          async seek(position: number) {
            pos = position;
          },
          async write(chunk: unknown) {
            if (typeof chunk !== "string") {
              data += chunk as string;
              pos = data.length;
              return;
            }
            data = data.slice(0, pos) + chunk + data.slice(pos + chunk.length);
            pos += chunk.length;
          },
          async close() {
            fileMap.set(filename, data);
          },
        };
      },
    };
  }

  const mockHandle = {
    name: "EmptyFolder",
    kind: "directory" as const,
    async queryPermission() {
      return "granted";
    },
    async requestPermission() {
      return "granted";
    },
    async isSameEntry(other: { name: string }) {
      return other.name === "EmptyFolder";
    },
    async *values() {
      for (const [name] of files) {
        yield { name, kind: "file" as const };
      }
    },
    async getFileHandle(filename: string, options?: { create?: boolean }) {
      if (files.has(filename) || options?.create) {
        return createMockFileHandle(filename, files);
      }
      throw new DOMException(`File not found: ${filename}`, "NotFoundError");
    },
    async getDirectoryHandle() {
      throw new DOMException("Not found", "NotFoundError");
    },
  };

  (window as any).showDirectoryPicker = () => Promise.resolve(mockHandle);
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

async function setupPage(
  page: Page,
  opts?: { missingAudio?: boolean; withSubfolders?: boolean },
) {
  await page.addInitScript(setupMockFileSystem, opts ?? {});
  await page.goto("/");
}

async function setupEmptyFolderPage(page: Page) {
  await page.addInitScript(setupEmptyMockFileSystem);
  await page.goto("/");
}

/** Navigate from welcome screen through folder selection to the editor. */
async function goToEditor(page: Page, opts?: { withSubfolders?: boolean }) {
  await setupPage(page, opts);
  await page
    .locator("welcome-view")
    .getByRole("button", { name: "Open CallerBuddySongs" })
    .click();
  await expect(page.locator("playlist-editor")).toBeVisible();
}

/** From the editor, add all 3 songs to the playlist. */
async function buildPlaylist(page: Page) {
  const addBtns = page.locator("playlist-editor").locator("button.add-btn");
  const count = await addBtns.count();
  for (let i = 0; i < count; i++) {
    await addBtns.nth(i).click();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe("CallerBuddy basic flow", () => {
  test("shows welcome screen on first load", async ({ page }) => {
    await setupPage(page);

    await expect(page.locator("welcome-view")).toBeVisible();
    await expect(
      page
        .locator("welcome-view")
        .getByRole("button", { name: "Instructions to Create CallerBuddySongs Folder" }),
    ).toBeVisible();
    await expect(
      page
        .locator("welcome-view")
        .getByRole("button", { name: "Open CallerBuddySongs" }),
    ).toBeVisible();
  });

  test("Open CallerBuddySongs is focused on load so Enter activates it", async ({
    page,
  }) => {
    await setupPage(page);

    const openBtn = page
      .locator("welcome-view")
      .locator("button.welcome-open");
    await expect(openBtn).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(page.locator("playlist-editor")).toBeVisible();
  });

  test("Enter activates the focused Open CallerBuddySongs button inside the instructions popup", async ({
    page,
  }) => {
    await setupPage(page);

    await page
      .locator("welcome-view")
      .getByRole("button", { name: "Instructions to Create CallerBuddySongs Folder" })
      .click();

    const modal = page.locator("welcome-view").locator(".instructions-modal");
    await expect(modal).toBeVisible();

    const modalOpenBtn = modal.locator("button.instructions-open");
    await expect(modalOpenBtn).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(page.locator("playlist-editor")).toBeVisible();
  });

  test("Add demo songs button keeps focus (not stolen by song table) so Enter clicks it", async ({
    page,
  }) => {
    await setupEmptyFolderPage(page);

    await page
      .locator("welcome-view")
      .getByRole("button", { name: "Open CallerBuddySongs" })
      .click();

    const modal = page.locator("app-shell").locator(".demo-offer-modal");
    await expect(modal).toBeVisible();

    const primaryBtn = modal.locator("button.fs-startup-primary");
    // Regression check: loading the (empty) folder used to move focus to the
    // song table after this button was focused, so Enter did nothing.
    await expect(primaryBtn).toBeFocused();

    await page.keyboard.press("Enter");
    // Clicking "Add demo songs" flips the label to "Downloading…" even if the
    // subsequent fetch later fails (no network in this test).
    await expect(primaryBtn).toHaveText(/Downloading/);
  });

  test("new-user instructions popup opens folder via same Open CallerBuddySongs path", async ({
    page,
  }) => {
    await setupPage(page);

    await page
      .locator("welcome-view")
      .getByRole("button", { name: "Instructions to Create CallerBuddySongs Folder" })
      .click();

    const modal = page.locator("welcome-view").locator(".instructions-modal");
    await expect(modal).toBeVisible();
    await expect(modal.locator("img.instructions-img")).toHaveCount(2);

    await modal.getByRole("button", { name: "Open CallerBuddySongs" }).click();
    await expect(page.locator("playlist-editor")).toBeVisible();
  });

  test("loads songs after choosing folder", async ({ page }) => {
    await goToEditor(page);

    const rows = page
      .locator("playlist-editor")
      .locator("table.song-table tbody tr");
    await expect(rows).toHaveCount(3);
  });

  test("displays correct song metadata and types", async ({ page }) => {
    await goToEditor(page);

    const editor = page.locator("playlist-editor");

    // Verify song titles are present
    await expect(editor.locator("td", { hasText: "Mountain Morning" })).toBeVisible();
    await expect(editor.locator("td", { hasText: "Sunny Side Singing" })).toBeVisible();
    await expect(editor.locator("td", { hasText: "Steady Groove Patter" })).toBeVisible();

    // Verify type column: 2 singing calls and 1 patter
    const singingCells = editor.locator(".type-cell .singing");
    const patterCells = editor.locator(".type-cell .patter");
    await expect(singingCells).toHaveCount(2);
    await expect(patterCells).toHaveCount(1);
  });

  test("highlights songs that are on the playlist", async ({ page }) => {
    await goToEditor(page);
    const editor = page.locator("playlist-editor");
    const rows = editor.locator("table.song-table tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(editor.locator("tr.song-row-on-playlist")).toHaveCount(0);

    await editor.locator("button.add-btn").nth(1).click();
    await expect(editor.locator("tr.song-row-on-playlist")).toHaveCount(1);

    // Move keyboard focus to another row so the playlist tint is unmixed.
    await rows.nth(0).locator(".title-cell").click();
    const highlighted = editor.locator("tr.song-row-on-playlist:not(.song-row-selected)");
    await expect(highlighted).toHaveCount(1);
    await expect(highlighted).toHaveCSS("background-color", "rgb(209, 253, 250)");
  });

  test("song context menu adds or removes depending on playlist membership", async ({
    page,
  }) => {
    await goToEditor(page);
    const editor = page.locator("playlist-editor");
    const row = editor.locator("table.song-table tbody tr").nth(0);
    const menu = editor.locator(".context-menu");
    const items = editor.locator("ol.playlist-list li.playlist-item");

    await row.locator(".title-cell").click({ button: "right" });
    await expect(menu.getByRole("menuitem", { name: "Add to end of playlist" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Add to start of playlist" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Remove from playlist" })).toHaveCount(0);

    await menu.getByRole("menuitem", { name: "Add to end of playlist" }).click();
    await expect(items).toHaveCount(1);
    await expect(row).toHaveClass(/song-row-on-playlist/);

    await row.locator(".title-cell").click({ button: "right" });
    await expect(menu.getByRole("menuitem", { name: "Remove from playlist" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Add to end of playlist" })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: "Add to start of playlist" })).toHaveCount(0);

    await menu.getByRole("menuitem", { name: "Remove from playlist" }).click();
    await expect(items).toHaveCount(0);
    await expect(row).not.toHaveClass(/song-row-on-playlist/);
  });

  test("builds a 3-song playlist", async ({ page }) => {
    await goToEditor(page);
    await buildPlaylist(page);

    const editor = page.locator("playlist-editor");
    const items = editor.locator("ol.playlist-list li.playlist-item");
    await expect(items).toHaveCount(3);

    const playBtn = editor.locator("button.primary", { hasText: "Play playlist" });
    await expect(playBtn).toBeEnabled();
  });

  test("filter Enter focuses the song list; + keeps the filter; Esc resets it", async ({
    page,
  }) => {
    await goToEditor(page);
    const editor = page.locator("playlist-editor");
    const filter = editor.locator(".filter-input");
    const table = editor.locator("table.song-table");
    const items = editor.locator("ol.playlist-list li.playlist-item");

    await page.keyboard.press("ControlOrMeta+f");
    await expect(filter).toBeFocused();
    await page.keyboard.type("Patter");
    await expect(
      table.locator("tbody tr").filter({ hasText: "Steady Groove Patter" }),
    ).toBeVisible();

    await page.keyboard.press("Enter");
    await expect(table).toBeFocused();

    await page.keyboard.press("=");
    await expect(items).toHaveCount(1);
    await expect(items).toContainText("Steady Groove Patter");
    await expect(filter).toHaveValue("Patter");

    await page.keyboard.press("Escape");
    await expect(filter).toHaveValue("");
    await expect(editor).toBeVisible();
  });

  test("plays a singing call with lyrics", async ({ page }) => {
    await goToEditor(page);
    await buildPlaylist(page);

    // Start playlist playback
    await page
      .locator("playlist-editor")
      .locator("button.primary", { hasText: "Play playlist" })
      .click();
    await expect(page.locator("playlist-play")).toBeVisible();

    // Play the first song (auto-selected)
    await page
      .locator("playlist-play")
      .locator("button.primary", { hasText: "Play song" })
      .click();
    await expect(page.locator("song-play")).toBeVisible();

    // Verify lyrics are displayed (singing call)
    await expect(
      page.locator("song-play").locator(".lyrics-content"),
    ).toBeVisible();

    // End the song quickly with Escape
    await page.keyboard.press("Escape");
    await expect(page.locator("song-play")).not.toBeVisible({ timeout: 5000 });

    // Should return to playlist-play
    await expect(page.locator("playlist-play")).toBeVisible();
  });

  test("plays a patter call with loop controls", async ({ page }) => {
    await goToEditor(page);

    // Add only the patter song (identified by its title)
    const editor = page.locator("playlist-editor");
    const patterRow = editor
      .locator("table.song-table tbody tr")
      .filter({ hasText: "Steady Groove Patter" });
    await patterRow.locator("button.add-btn").click();

    // Start playlist playback
    await editor.locator("button.primary", { hasText: "Play playlist" }).click();
    await expect(page.locator("playlist-play")).toBeVisible();

    // Play the patter song
    await page
      .locator("playlist-play")
      .locator("button.primary", { hasText: "Play song" })
      .click();
    await expect(page.locator("song-play")).toBeVisible();

    // Verify loop controls are shown (patter, no lyrics)
    await expect(
      page.locator("song-play").locator(".patter-controls"),
    ).toBeVisible();

    // End the song quickly
    await page.keyboard.press("Escape");
    await expect(page.locator("song-play")).not.toBeVisible({ timeout: 5000 });
    await expect(page.locator("playlist-play")).toBeVisible();
  });

  test("shows an error when audio fails to load", async ({ page }) => {
    await setupPage(page, { missingAudio: true });
    await page
      .locator("welcome-view")
      .getByRole("button", { name: "Open CallerBuddySongs" })
      .click();
    await expect(page.locator("playlist-editor")).toBeVisible();

    const editor = page.locator("playlist-editor");
    const missingRow = editor
      .locator("table.song-table tbody tr")
      .filter({ hasText: "Missing Audio" });
    await missingRow.locator("button.add-btn").click();
    await editor.locator("button.primary", { hasText: "Play playlist" }).click();
    await expect(page.locator("playlist-play")).toBeVisible();

    await page
      .locator("playlist-play")
      .locator("button.primary", { hasText: "Play song" })
      .click();
    await expect(page.locator("song-play")).not.toBeVisible();
    await expect(page.getByRole("alert")).toContainText("Could not play");
  });

  test("Song History is disabled until a folder is open", async ({ page }) => {
    await setupPage(page);
    await page.getByRole("button", { name: "Menu" }).click();
    await expect(page.getByRole("menuitem", { name: "Song History" })).toBeDisabled();
  });

  test("Song History is empty before any qualifying play", async ({ page }) => {
    await goToEditor(page);
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("menuitem", { name: "Song History" }).click();
    const history = page.locator("song-history-view");
    await expect(history).toBeVisible();
    await expect(history).toContainText("No plays yet");
  });

  test("Song History lists a song after it plays through", async ({ page }) => {
    await goToEditor(page);
    const row = page
      .locator("playlist-editor")
      .locator("table.song-table tbody tr")
      .filter({ hasText: "Sunny Side Singing" });
    await row.getByRole("button", { name: "▶" }).click();
    await expect(page.locator("song-play")).toBeVisible();
    // 1-second singing call reaches the end and counts as a play.
    await expect(page.locator("song-play")).not.toBeVisible({ timeout: 8000 });

    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("menuitem", { name: "Song History" }).click();
    const history = page.locator("song-history-view");
    await expect(history).toBeVisible();
    const played = history.locator("tbody tr").filter({ hasText: "Sunny Side Singing" });
    await expect(played).toHaveCount(1);
    await expect(played).toContainText("SQD 101");
    await expect(played).toContainText("50");
    await expect(played).toContainText("1.00");
  });

  test("opens song import from folder and can cancel", async ({ page }) => {
    await goToEditor(page);

    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("menuitem", { name: /Import Song from Folder/ }).click();

    const onboard = page.locator("song-onboard");
    await expect(onboard).toBeVisible();
    await expect(onboard.getByRole("heading", { name: "Import Test" })).toBeVisible();

    const patterBox = onboard.getByRole("checkbox", {
      name: "import as patter music (no lyrics)",
    });
    await expect(patterBox).toBeVisible();
    await expect(patterBox).not.toBeChecked();
    await expect(onboard).toContainText("Source lyrics were converted");
    await expect(onboard).toContainText("Lyrics:");

    await patterBox.check();
    await expect(patterBox).toBeChecked();
    await expect(onboard).not.toContainText("Source lyrics were converted");
    await expect(onboard.locator("lyrics-editor")).toHaveCount(0);
    await expect(onboard).toContainText("imported as a patter");
    await expect(onboard).toContainText("No lyrics file will be created");

    await patterBox.uncheck();
    await expect(onboard).toContainText("Source lyrics were converted");
    await expect(onboard.getByRole("heading", { name: "Import Test" })).toBeVisible();
    await expect(onboard.locator("lyrics-editor")).toHaveCount(1);

    await onboard.getByRole("button", { name: "Cancel" }).click();
    await expect(onboard).not.toBeVisible();
  });

  test("folder menu moves all songs (non-recursively), skipping name clashes", async ({
    page,
  }) => {
    await goToEditor(page, { withSubfolders: true });
    const editor = page.locator("playlist-editor");
    const songRows = editor.locator("table.song-table tbody tr");

    await editor.getByRole("button", { name: "More actions for folder Old" }).click();
    await editor.getByRole("menuitem", { name: "Move all songs…" }).click();
    const dialog = editor.getByRole("dialog", { name: "Move all songs" });
    await expect(dialog.getByRole("combobox")).toHaveValue("");
    await expect(dialog.getByRole("option")).toHaveText(["TestFolder", "Old/Deep"]);
    await dialog.getByRole("button", { name: "Move songs" }).click();

    await expect(page.getByText("Moved 1 song to TestFolder.")).toBeVisible();
    await expect(page.getByText("RYL 202 - Mountain Morning.wav")).toBeVisible();
    await page.getByRole("button", { name: "OK" }).click();
    await expect(songRows.filter({ hasText: "Moved Song" })).toHaveCount(1);
    await expect(songRows.filter({ hasText: "Deep Song" })).toHaveCount(0);
  });

  test("folder menu deletes a folder after confirmation", async ({ page }) => {
    await goToEditor(page, { withSubfolders: true });
    const editor = page.locator("playlist-editor");
    const folderRow = editor.locator("tr.folder-row").filter({ hasText: "Old" });
    await expect(folderRow).toHaveCount(1);

    await editor.getByRole("button", { name: "More actions for folder Old" }).click();
    await editor.getByRole("menuitem", { name: "Delete folder…" }).click();
    const dialog = editor.getByRole("dialog", { name: "Delete folder?" });
    await expect(dialog).toContainText("3 songs");
    await expect(dialog).toContainText("4 files in total, including 1 subfolder");

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(folderRow).toHaveCount(1);

    await editor.getByRole("button", { name: "More actions for folder Old" }).click();
    await editor.getByRole("menuitem", { name: "Delete folder…" }).click();
    await dialog.getByRole("button", { name: "Delete folder" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(folderRow).toHaveCount(0);
  });

  test("saves a playlist to a file, restores it, and Undo brings back the old one", async ({
    page,
  }) => {
    await goToEditor(page);
    const editor = page.locator("playlist-editor");
    const items = editor.locator("ol.playlist-list li.playlist-item");
    const saveBtn = editor.getByRole("button", { name: "Save playlist" });
    const restoreBtn = editor.getByRole("button", { name: "Restore playlist" });

    await expect(saveBtn).toBeDisabled();
    await buildPlaylist(page);
    await expect(items).toHaveCount(3);

    await saveBtn.click();
    const saveDialog = editor.getByRole("dialog", { name: "Save playlist" });
    const nameBox = saveDialog.getByRole("textbox", { name: "Playlist name" });
    await expect(nameBox).toHaveValue(/^Dance\.\d\d-\d\d$/);
    await expect(nameBox).toBeFocused();
    await nameBox.fill("Club Night");
    await saveDialog.getByRole("button", { name: "Save" }).click();
    await expect(saveDialog).toHaveCount(0);

    // The playlists folder is not a song folder.
    await expect(editor.locator("tr.folder-row")).toHaveCount(0);

    // Saving under the same name (any case) asks before replacing.
    await saveBtn.click();
    await nameBox.fill("club night");
    await saveDialog.getByRole("button", { name: "Save" }).click();
    const replaceDialog = editor.getByRole("dialog", { name: "Replace playlist?" });
    await expect(replaceDialog).toContainText("Club Night");
    await replaceDialog.getByRole("button", { name: "Back" }).click();
    await page.keyboard.press("Escape");
    await expect(saveDialog).toHaveCount(0);

    await items.first().getByRole("button", { name: "×" }).click();
    await items.first().getByRole("button", { name: "×" }).click();
    await expect(items).toHaveCount(1);

    await restoreBtn.click();
    const restoreDialog = editor.getByRole("dialog", { name: "Restore playlist" });
    await expect(restoreDialog.locator(".pl-name")).toHaveText(["Club Night"]);
    await page.keyboard.press("Enter");
    await expect(restoreDialog).toHaveCount(0);
    await expect(items).toHaveCount(3);

    await editor.getByRole("button", { name: "Undo" }).click();
    await expect(items).toHaveCount(1);

    await restoreBtn.click();
    await restoreDialog.getByRole("button", { name: "Delete Club Night" }).click();
    const deleteDialog = editor.getByRole("dialog", { name: "Delete playlist?" });
    await deleteDialog.getByRole("button", { name: "Delete" }).click();
    await expect(restoreDialog).toContainText("No saved playlists yet");
    await expect(restoreDialog.getByRole("button", { name: "Restore" })).toBeDisabled();
  });

  test("playlist dialogs link to their help section", async ({ page }) => {
    await goToEditor(page);
    const editor = page.locator("playlist-editor");
    await editor.getByRole("button", { name: "Restore playlist" }).click();
    await editor
      .getByRole("dialog", { name: "Restore playlist" })
      .getByRole("button", { name: "Help for saving and restoring playlists" })
      .click();
    await expect(page.locator("help-view")).toBeVisible();
    await expect(
      page.locator("help-view").getByRole("heading", { name: "Saving and Restoring Playlists" }),
    ).toBeInViewport();
  });

  test("bulk imports a folder of songs", async ({ page }) => {
    await goToEditor(page);

    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("menuitem", { name: /Bulk Import/ }).click();

    const bulk = page.locator("bulk-import");
    await expect(bulk).toBeVisible();
    const music = "C4 100 - Import Test.wav";
    await expect(bulk.getByRole("checkbox", { name: `Import ${music}` })).toBeChecked();
    // "C4" is not a catalog label (2-5 letters), so the whole name becomes the title.
    await expect(bulk.getByRole("textbox", { name: `Label for ${music}` })).toHaveValue("");
    await expect(bulk.getByRole("textbox", { name: `Title for ${music}` })).toHaveValue(
      "C4 100 - Import Test",
    );
    const type = bulk.getByRole("combobox", { name: `Type for ${music}` });
    await expect(type).toHaveValue("singing");
    await expect(bulk).toContainText("Lyrics from C4 100 - Import Test.md");

    await type.selectOption("patter");
    await expect(bulk).toContainText("C4 100 - Import Test.md will not be used");
    await type.selectOption("singing");

    const unused = bulk.locator("details.unused");
    await expect(unused).toContainText("1 file was not used");
    await expect(unused.getByText("Cover.jpg")).not.toBeVisible();
    await unused.locator("summary").click();
    await expect(unused.getByText("Cover.jpg")).toBeVisible();

    const target = bulk.getByRole("textbox", { name: /Target folder/ });
    await target.fill("../x");
    await expect(bulk).toContainText("That folder name is not allowed");
    await expect(bulk.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
    await target.fill("");

    await bulk.getByRole("button", { name: "Import", exact: true }).click();
    await expect(bulk).not.toBeVisible();
    await expect(
      page.locator("playlist-editor").locator("table.song-table tbody tr").filter({ hasText: "Import Test" }),
    ).toHaveCount(1);
  });
});
