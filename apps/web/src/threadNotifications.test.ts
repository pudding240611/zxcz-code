import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveWindowTitle } from "./branding.logic";

const SOUND_SECONDS = 0.6;

it.each([false, true])("hides work details from window and browser tab titles (%s)", (desktop) => {
  const input = {
    appDisplayName: "zxcz Code",
    projectTitle: "Private project",
    threadTitle: "Private thread",
    screenReader: { threadStatus: "Agent finished" },
    desktop,
  };
  expect(resolveWindowTitle({ ...input, hideNotificationContent: true })).toBe("zxcz Code");
  expect(resolveWindowTitle({ ...input, hideNotificationContent: false })).toContain(
    "Agent finished: Private thread - Private project",
  );
});

const audio = { currentTime: 0, started: 0 };

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "uses the device privacy preference for thread and guide alerts (%s)",
  async (hide) => {
    const { notificationCopy, guideNotificationCopy } = await import("./threadNotifications");
    expect(notificationCopy("Input needed", "Private project / thread", hide)).toEqual(
      hide
        ? { title: "zxcz Code", body: "Input needed" }
        : { title: "Input needed", body: "Private project / thread" },
    );
    expect(
      guideNotificationCopy("Review guide failed", "Private repo: command failed", hide),
    ).toEqual(
      hide
        ? { title: "zxcz Code", body: "A review guide needs your attention" }
        : { title: "Review guide failed", body: "Private repo: command failed" },
    );
  },
);

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(2);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });
});
