import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createDebugLogger } from "./debugLog";

const debugGlobals = globalThis as Record<string, unknown>;

afterEach(() => {
  delete debugGlobals.__ZXCZ_DEBUG__;
  delete debugGlobals.__T3_DEBUG__;
});

describe("createDebugLogger", () => {
  it("reads __ZXCZ_DEBUG__ first and formats with the zxcz prefix", () => {
    using log = vi.spyOn(console, "log").mockImplementation(() => {});
    debugGlobals.__ZXCZ_DEBUG__ = ["sync"];
    debugGlobals.__T3_DEBUG__ = true;

    const syncLogger = createDebugLogger("sync");
    const otherLogger = createDebugLogger("other");

    expect(syncLogger.isEnabled()).toBe(true);
    expect(otherLogger.isEnabled()).toBe(false);

    syncLogger.log("connected", { ok: true });
    otherLogger.log("ignored");

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("[zxcz-sync] connected", { ok: true });
  });

  it("falls back to legacy __T3_DEBUG__ when __ZXCZ_DEBUG__ is unset", () => {
    using log = vi.spyOn(console, "log").mockImplementation(() => {});
    debugGlobals.__T3_DEBUG__ = ["legacy"];

    const logger = createDebugLogger("legacy");
    expect(logger.isEnabled()).toBe(true);

    logger.log("ready");
    expect(log).toHaveBeenCalledWith("[zxcz-legacy] ready");
  });
});
