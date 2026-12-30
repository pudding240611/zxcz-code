import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { EnvironmentId } from "@t3tools/contracts";

import { layerRemoteHttpClient } from "../rpc/http.ts";
import {
  fetchRemoteEnvironmentDescriptor,
  LEGACY_T3_ENVIRONMENT_DESCRIPTOR_PATH,
  ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH,
} from "./descriptor.ts";

const SAMPLE_DESCRIPTOR = {
  environmentId: EnvironmentId.make("env-123"),
  label: "Dev Host",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.1.0",
  capabilities: { terminalPanel: true },
};

describe("fetchRemoteEnvironmentDescriptor", () => {
  it.effect("prefers /.well-known/zxcz/environment when available", () =>
    Effect.gen(function* () {
      const requestedUrls: string[] = [];
      const fetchFn: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
          return new Response(JSON.stringify(SAMPLE_DESCRIPTOR), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      const result = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: "https://remote.example.test",
      }).pipe(Effect.provide(layerRemoteHttpClient(fetchFn)));

      expect(result.environmentId).toBe("env-123");
      expect(requestedUrls).toEqual(["https://remote.example.test/.well-known/zxcz/environment"]);
    }),
  );

  it.effect("falls back to /.well-known/t3/environment on 404 from zxcz endpoint", () =>
    Effect.gen(function* () {
      const requestedUrls: string[] = [];
      const fetchFn: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.endsWith(LEGACY_T3_ENVIRONMENT_DESCRIPTOR_PATH)) {
          return new Response(JSON.stringify(SAMPLE_DESCRIPTOR), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      const result = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: "https://remote.example.test",
      }).pipe(Effect.provide(layerRemoteHttpClient(fetchFn)));

      expect(result.environmentId).toBe("env-123");
      expect(requestedUrls).toEqual([
        "https://remote.example.test/.well-known/zxcz/environment",
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );

  it.effect("does not fall back on non-404 errors", () =>
    Effect.gen(function* () {
      const requestedUrls: string[] = [];
      const fetchFn: typeof globalThis.fetch = async (input) => {
        requestedUrls.push(String(input));
        return new Response("Internal Error", { status: 500 });
      };

      const exit = yield* Effect.exit(
        fetchRemoteEnvironmentDescriptor({
          httpBaseUrl: "https://remote.example.test",
        }).pipe(Effect.provide(layerRemoteHttpClient(fetchFn))),
      );

      expect(exit._tag).toBe("Failure");
      expect(requestedUrls).toEqual(["https://remote.example.test/.well-known/zxcz/environment"]);
    }),
  );
});
