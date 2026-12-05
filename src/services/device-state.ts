/**
 * Per-device state in localStorage (key `cbDeviceState`): the device name and
 * the settings listed in DEVICE_SETTING_KEYS (playlist, panel sizes, lyrics
 * scales, playlist editor view). Never synced through CallerBuddyRoot, so a
 * read-only device can still remember them. Cleared by Reset CallerBuddy.
 */

import {
  DEVICE_SETTING_KEYS,
  pickSettings,
  type Settings,
  type SettingsSubset,
} from "../models/settings.js";
import { log } from "./logger.js";

export const DEVICE_STATE_KEY = "cbDeviceState";

export type DeviceSettings = SettingsSubset<typeof DEVICE_SETTING_KEYS>;

interface StoredDeviceState {
  deviceName?: string;
  /** Raw device settings; normalized by normalizeSettings when merged. */
  settings?: Record<string, unknown>;
}

function readStored(): StoredDeviceState {
  try {
    const raw = localStorage.getItem(DEVICE_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as StoredDeviceState) : {};
  } catch (err) {
    log.warn("device-state: could not read localStorage:", err);
    return {};
  }
}

function writeStored(state: StoredDeviceState): void {
  try {
    localStorage.setItem(DEVICE_STATE_KEY, JSON.stringify(state));
  } catch (err) {
    log.warn("device-state: could not write localStorage:", err);
  }
}

/** Stored device settings, or null when this device has never saved any. */
export function loadDeviceSettings(): Record<string, unknown> | null {
  const s = readStored().settings;
  return typeof s === "object" && s !== null ? s : null;
}

/** Merge device-scoped fields of `patch` into the stored device settings. */
export function saveDeviceSettings(patch: Partial<Settings>): void {
  const device: DeviceSettings = pickSettings(patch, DEVICE_SETTING_KEYS);
  if (Object.keys(device).length === 0) return;
  const stored = readStored();
  writeStored({ ...stored, settings: { ...(stored.settings ?? {}), ...device } });
}

export function getDeviceName(): string {
  const n = readStored().deviceName;
  return typeof n === "string" ? n.trim() : "";
}

export function setDeviceName(name: string): void {
  writeStored({ ...readStored(), deviceName: name.trim() });
}
