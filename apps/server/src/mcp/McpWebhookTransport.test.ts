import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import * as McpWebhookTransport from "./McpWebhookTransport.ts";

it.each([
  ["127.0.0.1", false],
  ["10.1.2.3", false],
  ["172.16.0.1", false],
  ["192.168.1.1", false],
  ["169.254.169.254", false],
  ["100.64.0.1", false],
  ["0.0.0.0", false],
  ["::1", false],
  ["fc00::1", false],
  ["fe80::1", false],
  ["::ffff:127.0.0.1", false],
  ["fec0::1", false],
  ["5f00::1", false],
  ["::ffff:0:102:304", false],
  ["fd00:c1::a9fe:a9fe", false],
  ["64:ff9b::169.254.169.254", false],
  ["64:ff9b:1::10.0.0.1", false],
  ["2002:a9fe:a9fe::1", false],
  ["2001:0000:4136:e378:8000:63bf:3fff:fdd2", false],
  ["8.8.8.8", true],
  ["2606:4700:4700::1111", true],
])("treats %s as globally routable: %s", (address, routable) => {
  expect(McpWebhookTransport.isGloballyRoutable(address)).toBe(routable);
});

it.effect("refuses private callbacks unless allowlisted, and the client never reaches them", () =>
  Effect.gen(function* () {
    yield* HttpRouter.serve(
      Layer.mergeAll(
        HttpRouter.add("POST", "/redirect", HttpServerResponse.redirect("/target")),
        HttpRouter.add("POST", "/target", HttpServerResponse.text("reached")),
      ),
      { disableListenLog: true, disableLogger: true },
    ).pipe(Layer.build);
    const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;
    const guard = McpWebhookTransport.make(["127.0.0.1"], { env: {} });
    const client = Context.get(yield* Layer.build(guard.layerClient), HttpClient.HttpClient);

    const refused = (url: string) =>
      guard.check(new URL(url)).pipe(
        Effect.flip,
        Effect.map((error) => error._tag),
      );
    expect(yield* refused("https://10.0.0.1/hook")).toBe("WebhookAddressRejected");
    expect(yield* refused("https://[::1]/hook")).toBe("WebhookAddressRejected");
    expect(yield* refused("https://localhost/hook")).toBe("WebhookAddressRejected");
    yield* guard.check(new URL(`http://127.0.0.1:${port}/hook`));
    expect(guard.allowsPlaintext(new URL("http://127.0.0.1/hook"))).toBe(true);
    expect(guard.allowsPlaintext(new URL("http://localhost/hook"))).toBe(false);

    // A redirect comes back as it is, never followed.
    const redirected = yield* client.post(`http://127.0.0.1:${port}/redirect`);
    expect(redirected.status).toBe(302);
    // The client resolves again when it connects, so a name for a private address fails there.
    const pinned = yield* Effect.flip(client.post(`http://localhost:${port}/target`));
    expect(pinned.reason._tag).toBe("TransportError");
    const cause = (pinned.reason as { readonly cause?: { readonly cause?: unknown } }).cause;
    expect(String(cause?.cause ?? cause)).toContain("localhost is not a public address");
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads webhook allowed hosts from ZXCZ_MCP_WEBHOOK_ALLOWED_HOSTS only", () =>
  Effect.gen(function* () {
    const read = (env: Readonly<Record<string, string>>) =>
      McpWebhookTransport.allowedHosts.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      );
    expect(yield* read({ T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" })).toEqual([]);
    expect(
      yield* read({
        ZXCZ_MCP_WEBHOOK_ALLOWED_HOSTS: "localhost",
        T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1",
      }),
    ).toEqual(["localhost"]);
    expect(
      yield* read({
        ZXCZ_MCP_WEBHOOK_ALLOWED_HOSTS: "   ",
        T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1",
      }),
    ).toEqual([]);
  }),
);

it.effect(
  "routes webhook requests through HTTP_PROXY and fails closed when ZXCZ_EGRESS_REQUIRE_PROXY=1 without proxy",
  () =>
    Effect.gen(function* () {
      const proxiedUrls: Array<string> = [];
      yield* HttpRouter.serve(
        HttpRouter.add("POST", "/hook", (req) => {
          proxiedUrls.push(req.url);
          return Effect.succeed(HttpServerResponse.text("proxied-ok"));
        }),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const proxyPort = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address))
        .port;

      const proxied = McpWebhookTransport.make([], {
        env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
      });
      const proxiedClient = Context.get(
        yield* Layer.build(proxied.layerClient),
        HttpClient.HttpClient,
      );
      const res = yield* proxiedClient.post("http://webhook.example.test/hook");
      expect(res.status).toBe(200);
      expect(yield* res.text).toBe("proxied-ok");
      expect(proxiedUrls.length).toBeGreaterThan(0);

      const failClosed = McpWebhookTransport.make(["127.0.0.1"], {
        env: { ZXCZ_EGRESS_REQUIRE_PROXY: "1" },
      });
      const failClosedClient = Context.get(
        yield* Layer.build(failClosed.layerClient),
        HttpClient.HttpClient,
      );
      const err = yield* Effect.flip(failClosedClient.post("http://webhook.example.test/hook"));
      expect(err.reason._tag).toBe("TransportError");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
