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

  it.effect("falls back to /.well-known/t3/environment on 200 text/html SPA fallback", () =>
    Effect.gen(function* () {
      const requestedUrls: string[] = [];
      const fetchFn: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
          return new Response("<!doctype html><html><body>SPA</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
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

  it.effect("does not fall back on 401, 403, or 500 errors", () =>
    Effect.gen(function* () {
      for (const status of [401, 403, 500]) {
        const requestedUrls: string[] = [];
        const fetchFn: typeof globalThis.fetch = async (input) => {
          requestedUrls.push(String(input));
          return new Response("Error", { status });
        };

        const exit = yield* Effect.exit(
          fetchRemoteEnvironmentDescriptor({
            httpBaseUrl: "https://remote.example.test",
          }).pipe(Effect.provide(layerRemoteHttpClient(fetchFn))),
        );

        expect(exit._tag).toBe("Failure");
        expect(requestedUrls).toEqual(["https://remote.example.test/.well-known/zxcz/environment"]);
      }
    }),
  );

  it.effect(
    "fails without falling back when zxcz endpoint returns valid JSON missing environmentId",
    () =>
      Effect.gen(function* () {
        const requestedUrls: string[] = [];
        const fetchFn: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
            return new Response(
              JSON.stringify({
                label: "Dev Host",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.1.0",
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return new Response(JSON.stringify(SAMPLE_DESCRIPTOR), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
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

  it.effect(
    "fails without falling back when zxcz endpoint returns malformed JSON or non-200 HTML",
    () =>
      Effect.gen(function* () {
        const responses = [
          new Response("{malformed json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
          new Response("<html><body>Created</body></html>", {
            status: 201,
            headers: { "content-type": "text/html" },
          }),
        ];

        for (const response of responses) {
          const requestedUrls: string[] = [];
          const fetchFn: typeof globalThis.fetch = async (input) => {
            const url = String(input);
            requestedUrls.push(url);
            if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
              return response.clone();
            }
            return new Response(JSON.stringify(SAMPLE_DESCRIPTOR), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };

          const exit = yield* Effect.exit(
            fetchRemoteEnvironmentDescriptor({
              httpBaseUrl: "https://remote.example.test",
            }).pipe(Effect.provide(layerRemoteHttpClient(fetchFn))),
          );

          expect(exit._tag).toBe("Failure");
          expect(requestedUrls).toEqual([
            "https://remote.example.test/.well-known/zxcz/environment",
          ]);
        }
      }),
  );

  it.effect(
    "falls back to /.well-known/t3/environment on 503 static-dir fallback from legacy headless server",
    () =>
      Effect.gen(function* () {
        const requestedUrls: string[] = [];
        const fetchFn: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
            return new Response("No static directory configured and no dev URL set.", {
              status: 503,
              headers: { "content-type": "text/plain; charset=utf-8" },
            });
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

  it.effect("does not fall back on generic 503 gateway or JSON errors", () =>
    Effect.gen(function* () {
      const responses = [
        new Response("Service Unavailable", {
          status: 503,
          headers: { "content-type": "text/plain" },
        }),
        new Response(JSON.stringify({ error: "Upstream unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
        new Response(
          JSON.stringify({ error: "No static directory configured and no dev URL set." }),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        ),
      ];

      for (const response of responses) {
        const requestedUrls: string[] = [];
        const fetchFn: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
            return response.clone();
          }
          return new Response(JSON.stringify(SAMPLE_DESCRIPTOR), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        };

        const exit = yield* Effect.exit(
          fetchRemoteEnvironmentDescriptor({
            httpBaseUrl: "https://remote.example.test",
          }).pipe(Effect.provide(layerRemoteHttpClient(fetchFn))),
        );

        expect(exit._tag).toBe("Failure");
        expect(requestedUrls).toEqual(["https://remote.example.test/.well-known/zxcz/environment"]);
      }
    }),
  );

  it.effect(
    "fails without falling back when 200 text/html response body is JSON missing environmentId",
    () =>
      Effect.gen(function* () {
        const requestedUrls: string[] = [];
        const fetchFn: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.endsWith(ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH)) {
            return new Response("{}", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          return new Response(JSON.stringify(SAMPLE_DESCRIPTOR), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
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
