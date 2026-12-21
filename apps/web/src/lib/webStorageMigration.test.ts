import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, vi } from "vite-plus/test";

import { browserThreadTriageOutboxStore } from "../connection/threadTriageOutboxStore";
import { startDefaultThemeAdoption } from "../hooks/useDefaultTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { bindAudioGrant, readCleanupGrant } from "../speech/voiceConsent";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { themeServerSettingsAtom } from "../state/server";
import { clearSnapShotSetupResume, readSnapShotSetupResume } from "./snapShotSetupResume";

function stubLocalStorage(initial: Record<string, string>) {
  const store = new Map(Object.entries(initial));
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  vi.stubGlobal("window", {
    localStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("localStorage", localStorage);
  return store;
}

describe("remaining web storage key migrations", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("migrates legacy snapShotSetupResume in place and clears both keys", () => {
    const store = stubLocalStorage({ "t3code:snap-shot-setup-resume:v1": "enabled" });
    expect(readSnapShotSetupResume()).toEqual({ wasEnabled: true });
    expect(store.get("zxcz:snap-shot-setup-resume:v1")).toBe("enabled");
    expect(store.has("t3code:snap-shot-setup-resume:v1")).toBe(false);

    store.set("t3code:snap-shot-setup-resume:v1", "disabled");
    clearSnapShotSetupResume();
    expect(store.size).toBe(0);
  });

  it.effect("migrates legacy thread-triage-outbox entries in place", () =>
    Effect.gen(function* () {
      const raw = JSON.stringify({ entries: [] });
      const store = stubLocalStorage({ "t3code:thread-triage-outbox": raw });
      yield* browserThreadTriageOutboxStore.update((entries) => entries);
      expect(store.get("zxcz:thread-triage-outbox")).toBe(raw);
      expect(store.has("t3code:thread-triage-outbox")).toBe(false);
    }),
  );

  it("migrates legacy voice consent audio, saved marker, and cleanup keys in place", () => {
    const pendingGrant = {
      pending: {
        id: "grant-1",
        destination: { kind: "cloud", environmentId: "env-1", provider: "openai" },
      },
      previous: null,
    };
    const store = stubLocalStorage({
      "t3code:voice-audio-grant:v1": JSON.stringify(pendingGrant),
      "t3code:voice-audio-grant:v1:saved:grant-1": "true",
      "t3code:voice-cleanup-grant:v1": JSON.stringify("cleanup-1"),
    });

    expect(bindAudioGrant("grant-1")()).toBe(true);
    expect(store.has("zxcz:voice-audio-grant:v1")).toBe(true);
    expect(store.has("t3code:voice-audio-grant:v1")).toBe(false);
    expect(store.get("zxcz:voice-audio-grant:v1:saved:grant-1")).toBe("true");
    expect(store.has("t3code:voice-audio-grant:v1:saved:grant-1")).toBe(false);

    expect(readCleanupGrant()).toBe("cleanup-1");
    expect(store.get("zxcz:voice-cleanup-grant:v1")).toBe(JSON.stringify("cleanup-1"));
    expect(store.has("t3code:voice-cleanup-grant:v1")).toBe(false);
  });

  it("migrates legacy parameterized default-theme and default-appearance adoption keys in place", () => {
    const envId = EnvironmentId.make("env-default-theme");
    const themeKey = `default-theme-applied:v2:${envId}`;
    const appearanceKey = `default-appearance-applied:v1:${envId}`;
    const store = stubLocalStorage({
      [`t3code:${themeKey}`]: "default@2026-08-28T00:00:00.000Z",
      [`t3code:${appearanceKey}`]: "dark@2026-08-28T00:00:00.000Z",
    });
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === localEnvironmentIdAtom) return envId as never;
      if (atom === themeServerSettingsAtom) {
        return {
          ...originalGet(themeServerSettingsAtom),
          defaultTheme: "default",
          defaultThemeSetAt: "2026-08-28T00:00:00.000Z",
          defaultAppearance: "dark",
          defaultAppearanceSetAt: "2026-08-28T00:00:00.000Z",
        } as never;
      }
      return originalGet(atom);
    });
    const stop = startDefaultThemeAdoption();
    try {
      expect(store.get(`zxcz:${themeKey}`)).toBe("default@2026-08-28T00:00:00.000Z");
      expect(store.has(`t3code:${themeKey}`)).toBe(false);
      expect(store.get(`zxcz:${appearanceKey}`)).toBe("dark@2026-08-28T00:00:00.000Z");
      expect(store.has(`t3code:${appearanceKey}`)).toBe(false);
    } finally {
      stop();
    }
  });
});
