import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerHttp from "./http.ts";

class DiscoveryTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.metadata,
) {}

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const testDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("env-discovery-test"),
  label: "Discovery Parity Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
  },
};

it.effect(
  "serves /.well-known/zxcz/environment and /.well-known/t3/environment with identical 200 contract payloads and headers",
  () =>
    Effect.gen(function* () {
      const layer = Layer.mergeAll(
        HttpApiBuilder.layer(DiscoveryTestApi).pipe(
          Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        ),
        ServerHttp.layerCanonicalEnvironmentDescriptorRoute,
        ServerHttp.layerBrowserApiCors,
      ).pipe(
        Layer.provide(
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(testDescriptor.environmentId),
              getDescriptor: Effect.succeed(testDescriptor),
            }),
          ),
        ),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "env-discovery-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(HttpServer.layerServices),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(layer);
      try {
        const origin = "https://client.example.test";
        const [canonical, legacy] = yield* Effect.promise(() =>
          Promise.all([
            handler(
              new Request("http://127.0.0.1/.well-known/zxcz/environment", {
                headers: { Origin: origin },
              }),
            ),
            handler(
              new Request("http://127.0.0.1/.well-known/t3/environment", {
                headers: { Origin: origin },
              }),
            ),
          ]),
        );

        assert.strictEqual(canonical.status, 200);
        assert.strictEqual(legacy.status, 200);

        const canonicalContentType = canonical.headers.get("content-type");
        const legacyContentType = legacy.headers.get("content-type");
        assert.isNotNull(canonicalContentType);
        assert.include(canonicalContentType, "application/json");
        assert.strictEqual(canonicalContentType, legacyContentType);

        const canonicalCors = canonical.headers.get("access-control-allow-origin");
        const legacyCors = legacy.headers.get("access-control-allow-origin");
        assert.strictEqual(canonicalCors, "*");
        assert.strictEqual(legacyCors, "*");

        const [canonicalRaw, legacyRaw] = yield* Effect.promise(() =>
          Promise.all([canonical.text(), legacy.text()]),
        );
        assert.strictEqual(canonicalRaw, legacyRaw);

        const canonicalDescriptor = decodeDescriptor(JSON.parse(canonicalRaw));
        const legacyDescriptor = decodeDescriptor(JSON.parse(legacyRaw));
        assert.deepStrictEqual(canonicalDescriptor, legacyDescriptor);
        assert.deepStrictEqual(canonicalDescriptor, testDescriptor);
      } finally {
        yield* Effect.promise(dispose);
      }
    }),
);
