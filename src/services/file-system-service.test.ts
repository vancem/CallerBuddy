import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReadOnlyError,
  appendTextFile,
  deleteFile,
  resetCallerBuddyBrowserState,
  resetNavigation,
  setWritesAllowed,
  writeBinaryFile,
  writeTextFile,
  writeTextFileIgnoringReadOnly,
} from "./file-system-service.js";

type FireMode = "success" | "blocked";

function installIndexedDb(
  mode: FireMode,
  databases: Array<{ name?: string }> = [],
) {
  const deleteDatabase = vi.fn(() => {
    const req = {
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onblocked: null as ((ev: Event) => void) | null,
      error: null as DOMException | null,
    };
    queueMicrotask(() => {
      if (mode === "success") req.onsuccess?.(new Event("success"));
      else req.onblocked?.(new Event("blocked"));
    });
    return req;
  });
  vi.stubGlobal("indexedDB", {
    deleteDatabase,
    databases: vi.fn(async () => databases),
    open: vi.fn(),
  });
  return deleteDatabase;
}

function mockReload() {
  const reload = vi.fn();
  vi.spyOn(resetNavigation, "reload").mockImplementation(reload);
  return reload;
}

function fakeDir() {
  const writable = {
    write: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    seek: vi.fn(async () => {}),
  };
  return {
    writable,
    handle: {
      name: "CallerBuddySongs",
      getFileHandle: vi.fn(async () => ({
        createWritable: async () => writable,
        getFile: async () => ({ size: 0 }),
      })),
      removeEntry: vi.fn(async () => {}),
    },
  };
}

afterEach(() => {
  setWritesAllowed(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("resetCallerBuddyBrowserState", () => {
  it("clears IndexedDB and reloads", async () => {
    const deleteDatabase = installIndexedDb("success");
    const reload = mockReload();

    await expect(resetCallerBuddyBrowserState()).resolves.toBe("reloaded");

    expect(deleteDatabase).toHaveBeenCalledWith("callerbuddy");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("returns needs-manual and does not reload when deleteDatabase stays blocked", async () => {
    vi.useFakeTimers();
    installIndexedDb("blocked", [{ name: "callerbuddy" }]);
    const reload = mockReload();

    const pending = resetCallerBuddyBrowserState();
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBe("needs-manual");

    expect(reload).not.toHaveBeenCalled();
  });
});

describe("write guard", () => {
  it("rejects every write helper while writes are off, without touching the folder", async () => {
    const { handle } = fakeDir();
    const dir = handle as unknown as FileSystemDirectoryHandle;
    setWritesAllowed(false);

    await expect(writeTextFile(dir, "a.json", "{}")).rejects.toBeInstanceOf(ReadOnlyError);
    await expect(appendTextFile(dir, "h.csv", "x\n")).rejects.toBeInstanceOf(ReadOnlyError);
    await expect(writeBinaryFile(dir, "a.mp3", new Uint8Array(1))).rejects.toBeInstanceOf(
      ReadOnlyError,
    );
    await expect(deleteFile(dir, "a.mp3")).rejects.toBeInstanceOf(ReadOnlyError);
    expect(handle.getFileHandle).not.toHaveBeenCalled();
    expect(handle.removeEntry).not.toHaveBeenCalled();
  });

  it("still lets the writer-lock write through", async () => {
    const { handle, writable } = fakeDir();
    setWritesAllowed(false);

    await writeTextFileIgnoringReadOnly(
      handle as unknown as FileSystemDirectoryHandle,
      "CallerBuddySettings.json",
      "{}",
    );
    expect(writable.write).toHaveBeenCalledWith("{}");
  });

  it("writes normally when writes are on", async () => {
    const { handle, writable } = fakeDir();
    await writeTextFile(handle as unknown as FileSystemDirectoryHandle, "a.json", "{}");
    expect(writable.write).toHaveBeenCalledWith("{}");
  });
});
