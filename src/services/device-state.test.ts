import { describe, it, expect, beforeEach } from "vitest";
import {
  DEVICE_STATE_KEY,
  getDeviceName,
  loadDeviceSettings,
  saveDeviceSettings,
  setDeviceName,
} from "./device-state.js";

describe("device-state", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("returns null settings and empty name for a new device", () => {
    expect(loadDeviceSettings()).toBeNull();
    expect(getDeviceName()).toBe("");
  });

  it("stores only device-scoped fields", () => {
    saveDeviceSettings({
      playlistPaths: ["a.mp3"],
      breakTimerMinutes: 9,
      writer: "Laptop",
    });
    expect(loadDeviceSettings()).toEqual({ playlistPaths: ["a.mp3"] });
  });

  it("merges successive patches", () => {
    saveDeviceSettings({ playlistPaths: ["a.mp3"] });
    saveDeviceSettings({ playlistPanelWidth: 320 });
    expect(loadDeviceSettings()).toEqual({ playlistPaths: ["a.mp3"], playlistPanelWidth: 320 });
  });

  it("does not create settings from a patch with no device fields", () => {
    saveDeviceSettings({ patterTimerMinutes: 4 });
    expect(loadDeviceSettings()).toBeNull();
  });

  it("keeps the device name and settings independent", () => {
    setDeviceName("  Chromebook ");
    saveDeviceSettings({ playlistPaths: ["b.mp3"] });
    expect(getDeviceName()).toBe("Chromebook");
    expect(loadDeviceSettings()).toEqual({ playlistPaths: ["b.mp3"] });
  });

  it("treats corrupt storage as a new device", () => {
    localStorage.setItem(DEVICE_STATE_KEY, "{not json");
    expect(loadDeviceSettings()).toBeNull();
    expect(getDeviceName()).toBe("");
  });
});
