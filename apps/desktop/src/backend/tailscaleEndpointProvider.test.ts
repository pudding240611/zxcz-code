import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import { resolveTailscaleAdvertisedEndpoints } from "./tailscaleEndpointProvider.ts";

const layerUnusedTailscaleExternalServices = Layer.mergeAll(
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("unexpected Tailscale HTTPS probe")),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("unexpected tailscale status process")),
  ),
);

const protonAndTailscaleInterfaces = {
  pvpnksintrf1: [{ address: "100.85.0.1", family: "IPv4", internal: false }],
  tailscale0: [{ address: "100.74.126.34", family: "IPv4", internal: false }],
};

const descriptorBody = (environmentId = "desktop-backend") => ({
  environmentId,
  label: "zxcz server",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.1.9",
  capabilities: { repositoryIdentity: true },
});

describe("tailscale endpoint provider", () => {
  it.effect("does not advertise Proton's CGNAT address as a Tailscale pairing endpoint", () =>
    Effect.gen(function* () {
      const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
        port: 3773,
        networkInterfaces: protonAndTailscaleInterfaces,
        statusJson: `{"Self":{"TailscaleIPs":["100.74.126.34"]}}`,
      });
      assert.deepEqual(
        endpoints.map((endpoint) => endpoint.httpBaseUrl),
        ["http://100.74.126.34:3773/"],
      );
    }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect("keeps native Tailscale interfaces with missing, malformed, or stale status", () =>
    Effect.gen(function* () {
      for (const interfaceName of ["tailscale0", "Tailscale"]) {
        for (const statusJson of [null, "not-json", `{"Self":{"TailscaleIPs":[]}}`]) {
          const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
            port: 3773,
            networkInterfaces: {
              pvpnksintrf1: protonAndTailscaleInterfaces.pvpnksintrf1,
              [interfaceName]: protonAndTailscaleInterfaces.tailscale0,
            },
            statusJson,
          });
          assert.deepEqual(
            endpoints.map((endpoint) => endpoint.httpBaseUrl),
            ["http://100.74.126.34:3773/"],
          );
        }
      }
    }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect(
    "recognizes a macOS Tailscale tunnel by its IPv6 address when status is unavailable",
    () =>
      Effect.gen(function* () {
        const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
          port: 3773,
          networkInterfaces: {
            utun3: [{ address: "100.85.0.1", family: "IPv4", internal: false }],
            utun4: [
              { address: "100.74.126.34", family: "IPv4", internal: false },
              { address: "fd7a:115c:a1e0::1234", family: "IPv6", internal: false },
            ],
          },
          statusJson: null,
        });
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.httpBaseUrl),
          ["http://100.74.126.34:3773/"],
        );
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect(
    "offers Tailscale HTTPS when Serve only exposes /.well-known/zxcz/environment and rejects mismatched environmentId",
    () =>
      Effect.gen(function* () {
        const runProbe = (servedEnvironmentId: string) =>
          Effect.gen(function* () {
            const localPaths: string[] = [];
            const httpsPaths: string[] = [];
            const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
              port: 3773,
              serveEnabled: true,
              networkInterfaces: {},
              statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":[]}}`,
            }).pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.make((request) => {
                  const url = new URL(request.url);
                  if (url.hostname === "127.0.0.1") {
                    localPaths.push(url.pathname);
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        url.pathname === "/.well-known/zxcz/environment"
                          ? Response.json(descriptorBody("desktop-backend"))
                          : new Response("Not Found", { status: 404 }),
                      ),
                    );
                  }
                  httpsPaths.push(url.pathname);
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      url.pathname === "/.well-known/zxcz/environment"
                        ? Response.json(descriptorBody(servedEnvironmentId))
                        : new Response("Not Found", { status: 404 }),
                    ),
                  );
                }),
              ),
            );
            return { localPaths, httpsPaths, statuses: endpoints.map((e) => e.status) };
          });

        const matched = yield* runProbe("desktop-backend");
        assert.deepEqual(matched.localPaths, ["/.well-known/zxcz/environment"]);
        assert.deepEqual(matched.httpsPaths, ["/.well-known/zxcz/environment"]);
        assert.deepEqual(matched.statuses, ["available"]);

        const mismatched = yield* runProbe("another-server");
        assert.deepEqual(mismatched.localPaths, ["/.well-known/zxcz/environment"]);
        assert.deepEqual(mismatched.httpsPaths, ["/.well-known/zxcz/environment"]);
        assert.deepEqual(mismatched.statuses, ["unavailable"]);
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect(
    "falls back from /.well-known/zxcz/environment only on 404 or 200 text/html for both loopback and HTTPS probes",
    () =>
      Effect.gen(function* () {
        const runScenario = (input: {
          readonly localZxcz?: () => Response;
          readonly httpsZxcz?: () => Response;
          readonly httpsLegacyId?: string;
        }) =>
          Effect.gen(function* () {
            const localPaths: string[] = [];
            const httpsPaths: string[] = [];
            const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
              port: 3773,
              serveEnabled: true,
              networkInterfaces: {},
              statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":[]}}`,
            }).pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.make((request) => {
                  const url = new URL(request.url);
                  if (url.hostname === "127.0.0.1") {
                    localPaths.push(url.pathname);
                    if (url.pathname === "/.well-known/zxcz/environment" && input.localZxcz) {
                      return Effect.succeed(HttpClientResponse.fromWeb(request, input.localZxcz()));
                    }
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(request, Response.json(descriptorBody())),
                    );
                  }
                  httpsPaths.push(url.pathname);
                  if (url.pathname === "/.well-known/zxcz/environment" && input.httpsZxcz) {
                    return Effect.succeed(HttpClientResponse.fromWeb(request, input.httpsZxcz()));
                  }
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json(descriptorBody(input.httpsLegacyId ?? "desktop-backend")),
                    ),
                  );
                }),
              ),
            );
            return { localPaths, httpsPaths, statuses: endpoints.map((e) => e.status) };
          });

        // Fallback allowed on 404 and 200 text/html (loopback)
        for (const makeResponse of [
          () => new Response("Not Found", { status: 404 }),
          () =>
            new Response("<!doctype html><html></html>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
        ]) {
          const res = yield* runScenario({ localZxcz: makeResponse });
          assert.deepEqual(res.localPaths, [
            "/.well-known/zxcz/environment",
            "/.well-known/t3/environment",
          ]);
          assert.deepEqual(res.httpsPaths, ["/.well-known/zxcz/environment"]);
          assert.deepEqual(res.statuses, ["available"]);
        }

        // Fallback allowed on 404 and 200 text/html (HTTPS)
        for (const makeResponse of [
          () => new Response("Not Found", { status: 404 }),
          () =>
            new Response("<!doctype html><html></html>", {
              status: 200,
              headers: { "content-type": "text/html" },
            }),
        ]) {
          const res = yield* runScenario({ httpsZxcz: makeResponse });
          assert.deepEqual(res.localPaths, ["/.well-known/zxcz/environment"]);
          assert.deepEqual(res.httpsPaths, [
            "/.well-known/zxcz/environment",
            "/.well-known/t3/environment",
          ]);
          assert.deepEqual(res.statuses, ["available"]);
        }

        // HTTPS fallback still validates environmentId
        const httpsFallbackMismatch = yield* runScenario({
          httpsZxcz: () => new Response("Not Found", { status: 404 }),
          httpsLegacyId: "different-backend",
        });
        assert.deepEqual(httpsFallbackMismatch.httpsPaths, [
          "/.well-known/zxcz/environment",
          "/.well-known/t3/environment",
        ]);
        assert.deepEqual(httpsFallbackMismatch.statuses, ["unavailable"]);

        // Non-fallbackable responses must never fall back on loopback OR HTTPS
        const nonFallbackResponses: ReadonlyArray<() => Response> = [
          () => new Response("Unauthorized", { status: 401 }),
          () => new Response("Forbidden", { status: 403 }),
          () => new Response("Server Error", { status: 500 }),
          () =>
            new Response("<!doctype html><html></html>", {
              status: 201,
              headers: { "content-type": "text/html" },
            }),
          () => new Response(null, { status: 204 }),
          () =>
            new Response("{malformed json", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          () =>
            new Response(
              JSON.stringify({
                label: "missing environmentId",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.1.9",
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
        ];

        for (const makeResponse of nonFallbackResponses) {
          const localRejected = yield* runScenario({ localZxcz: makeResponse });
          assert.deepEqual(localRejected.localPaths, ["/.well-known/zxcz/environment"]);
          assert.deepEqual(localRejected.httpsPaths, []);
          assert.deepEqual(localRejected.statuses, ["unavailable"]);

          const httpsRejected = yield* runScenario({ httpsZxcz: makeResponse });
          assert.deepEqual(httpsRejected.localPaths, ["/.well-known/zxcz/environment"]);
          assert.deepEqual(httpsRejected.httpsPaths, ["/.well-known/zxcz/environment"]);
          assert.deepEqual(httpsRejected.statuses, ["unavailable"]);
        }
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect(
    "enforces a shared timeout budget across primary and fallback requests for loopback and HTTPS probes",
    () =>
      Effect.gen(function* () {
        // Loopback shared 5s budget: 3s primary 404 + 3s legacy 200 > 5s => times out
        const localPaths: string[] = [];
        const httpsPaths: string[] = [];
        const localTimeoutFiber = yield* resolveTailscaleAdvertisedEndpoints({
          port: 3773,
          serveEnabled: true,
          networkInterfaces: {},
          statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":[]}}`,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.gen(function* () {
                const url = new URL(request.url);
                if (url.hostname === "127.0.0.1") {
                  localPaths.push(url.pathname);
                  yield* Effect.sleep(Duration.seconds(3));
                  return HttpClientResponse.fromWeb(
                    request,
                    url.pathname === "/.well-known/zxcz/environment"
                      ? new Response("Not Found", { status: 404 })
                      : Response.json(descriptorBody()),
                  );
                }
                httpsPaths.push(url.pathname);
                return HttpClientResponse.fromWeb(request, Response.json(descriptorBody()));
              }),
            ),
          ),
          Effect.forkChild,
        );

        yield* TestClock.adjust(Duration.seconds(3));
        yield* TestClock.adjust(Duration.seconds(2));
        const localTimeoutEndpoints = yield* Fiber.join(localTimeoutFiber);
        assert.deepEqual(localPaths, [
          "/.well-known/zxcz/environment",
          "/.well-known/t3/environment",
        ]);
        assert.deepEqual(httpsPaths, []);
        assert.deepEqual(
          localTimeoutEndpoints.map((e) => e.status),
          ["unavailable"],
        );

        // HTTPS shared 2.5s budget: 1.5s primary 404 + 1.5s legacy 200 > 2.5s => times out
        const httpsTimeoutLocalPaths: string[] = [];
        const httpsTimeoutPaths: string[] = [];
        const httpsTimeoutFiber = yield* resolveTailscaleAdvertisedEndpoints({
          port: 3773,
          serveEnabled: true,
          networkInterfaces: {},
          statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":[]}}`,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.gen(function* () {
                const url = new URL(request.url);
                if (url.hostname === "127.0.0.1") {
                  httpsTimeoutLocalPaths.push(url.pathname);
                  return HttpClientResponse.fromWeb(request, Response.json(descriptorBody()));
                }
                httpsTimeoutPaths.push(url.pathname);
                yield* Effect.sleep(Duration.millis(1_500));
                return HttpClientResponse.fromWeb(
                  request,
                  url.pathname === "/.well-known/zxcz/environment"
                    ? new Response("Not Found", { status: 404 })
                    : Response.json(descriptorBody()),
                );
              }),
            ),
          ),
          Effect.forkChild,
        );

        yield* TestClock.adjust(Duration.millis(1_500));
        yield* TestClock.adjust(Duration.millis(1_000));
        const httpsTimeoutEndpoints = yield* Fiber.join(httpsTimeoutFiber);
        assert.deepEqual(httpsTimeoutLocalPaths, ["/.well-known/zxcz/environment"]);
        assert.deepEqual(httpsTimeoutPaths, [
          "/.well-known/zxcz/environment",
          "/.well-known/t3/environment",
        ]);
        assert.deepEqual(
          httpsTimeoutEndpoints.map((e) => e.status),
          ["unavailable"],
        );
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );
});
