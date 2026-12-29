import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const secureStore = vi.hoisted(() => new Map<string, string>());

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn((key: string) => Promise.resolve(secureStore.get(key) ?? null)),
  setItemAsync: vi.fn((key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  }),
  deleteItemAsync: vi.fn((key: string) => {
    secureStore.delete(key);
    return Promise.resolve();
  }),
}));

import { managedRelayAccessTokenStore } from "./managedRelayTokenStore";

it.effect("falls back to an empty cache when persisted data is invalid", () =>
  Effect.gen(function* () {
    secureStore.clear();
    secureStore.set("zxcz.cloud.relay-access-tokens", "not-json");

    expect(yield* managedRelayAccessTokenStore.load).toEqual([]);
  }),
);

it.effect("migrates legacy t3code.cloud.relay-access-tokens in place", () =>
  Effect.gen(function* () {
    secureStore.clear();
    const payload = JSON.stringify({
      version: 1,
      entries: [
        {
          accountId: "acct-1",
          clientId: "t3-mobile",
          relayUrl: "https://relay.example.com",
          thumbprint: "thumb-1",
          scopes: ["environment:connect"],
          accessToken: "tok-1",
          expiresAtMillis: 9_999_999_999_999,
        },
      ],
    });
    secureStore.set("t3code.cloud.relay-access-tokens", payload);

    const loaded = yield* managedRelayAccessTokenStore.load;

    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.accessToken).toBe("tok-1");
    expect(secureStore.get("zxcz.cloud.relay-access-tokens")).toBe(payload);
    expect(secureStore.has("t3code.cloud.relay-access-tokens")).toBe(false);
  }),
);

it.effect(
  "does not resurrect cleared relay tokens from legacy storage even if legacy deletion fails",
  () =>
    Effect.gen(function* () {
      secureStore.clear();
      const payload = JSON.stringify({
        version: 1,
        entries: [
          {
            accountId: "acct-1",
            clientId: "t3-mobile",
            relayUrl: "https://relay.example.test",
            thumbprint: "thumb-1",
            scopes: ["environment:connect"],
            accessToken: "tok-old",
            expiresAtMillis: 9_999_999_999_999,
          },
        ],
      });
      secureStore.set("t3code.cloud.relay-access-tokens", payload);
      const { deleteItemAsync } = yield* Effect.promise(() => import("expo-secure-store"));
      vi.mocked(deleteItemAsync).mockRejectedValueOnce(new Error("delete failed"));

      yield* managedRelayAccessTokenStore.clear;

      expect(yield* managedRelayAccessTokenStore.load).toEqual([]);
    }),
);
