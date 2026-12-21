import {
  readMigratedStorageValue,
  removeMigratedStorageValue,
  writeMigratedStorageValue,
} from "./zxczStorage";

const STORAGE_KEY = "zxcz:snap-shot-setup-resume:v1";
let startupChecked = false;

export function readSnapShotSetupResume(): { wasEnabled: boolean } | null {
  try {
    const value = readMigratedStorageValue(window.localStorage, STORAGE_KEY);
    if (value === "enabled" || value === "disabled") return { wasEnabled: value === "enabled" };
  } catch {}
  return null;
}

export function saveSnapShotSetupResume(wasEnabled: boolean): void {
  try {
    writeMigratedStorageValue(
      window.localStorage,
      STORAGE_KEY,
      wasEnabled ? "enabled" : "disabled",
    );
  } catch {}
}

export function clearSnapShotSetupResume(): void {
  try {
    removeMigratedStorageValue(window.localStorage, STORAGE_KEY);
  } catch {}
}

// Check once per startup so opening System Settings cannot redirect later navigation.
export function shouldResumeSnapShotSetupOnStartup(): boolean {
  if (startupChecked) return false;
  startupChecked = true;
  return readSnapShotSetupResume() !== null;
}
