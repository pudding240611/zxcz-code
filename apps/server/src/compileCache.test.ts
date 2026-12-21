import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, expect, vi } from "vite-plus/test";

const flushCompileCacheMock = vi.hoisted(() => vi.fn());

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  return {
    ...actual,
    flushCompileCache: flushCompileCacheMock,
  };
});

import { flushCompileCache } from "./compileCache.ts";

const PRIMARY_SYMBOL = Symbol.for("zxcz.preparedServerCache");
const LEGACY_SYMBOL = Symbol.for("t3code.preparedServerCache");

describe("flushCompileCache", () => {
  afterEach(() => {
    flushCompileCacheMock.mockReset();
    Reflect.deleteProperty(globalThis, PRIMARY_SYMBOL);
    Reflect.deleteProperty(globalThis, LEGACY_SYMBOL);
  });

  it.effect("flushes when no preparedServerCache symbol is set", () =>
    Effect.gen(function* () {
      yield* flushCompileCache;
      expect(flushCompileCacheMock).toHaveBeenCalledOnce();
    }),
  );

  it.effect("skips flushing when zxcz.preparedServerCache is set", () =>
    Effect.gen(function* () {
      Reflect.set(globalThis, PRIMARY_SYMBOL, true);
      yield* flushCompileCache;
      expect(flushCompileCacheMock).not.toHaveBeenCalled();
    }),
  );

  it.effect("skips flushing when only legacy t3code.preparedServerCache is set", () =>
    Effect.gen(function* () {
      Reflect.set(globalThis, LEGACY_SYMBOL, true);
      yield* flushCompileCache;
      expect(flushCompileCacheMock).not.toHaveBeenCalled();
    }),
  );
});
