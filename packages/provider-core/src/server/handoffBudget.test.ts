import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { DEFAULT_HANDOFF_TOKEN_CAP, handoffTokenCapConfig } from "./handoffBudget.ts";

const readCap = (env: Record<string, string>) =>
  handoffTokenCapConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

describe("handoffTokenCapConfig", () => {
  it.effect("prefers ZXCZ_CONTEXT_HANDOFF_TOKEN_CAP and falls back to T3CODE_* when blank", () =>
    Effect.gen(function* () {
      expect(yield* readCap({})).toBe(DEFAULT_HANDOFF_TOKEN_CAP);
      expect(yield* readCap({ T3CODE_CONTEXT_HANDOFF_TOKEN_CAP: "24000" })).toBe(24_000);
      expect(
        yield* readCap({
          ZXCZ_CONTEXT_HANDOFF_TOKEN_CAP: "32000",
          T3CODE_CONTEXT_HANDOFF_TOKEN_CAP: "24000",
        }),
      ).toBe(32_000);
      expect(
        yield* readCap({
          ZXCZ_CONTEXT_HANDOFF_TOKEN_CAP: "  ",
          T3CODE_CONTEXT_HANDOFF_TOKEN_CAP: "24000",
        }),
      ).toBe(24_000);
    }),
  );
});
