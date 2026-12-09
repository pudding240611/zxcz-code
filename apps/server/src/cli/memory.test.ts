import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MemoryListInput, WS_METHODS } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as TestClock from "effect/testing/TestClock";

import { deriveServerPaths } from "../config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { memoryCommand } from "./memory.ts";

const run = Command.runWith(memoryCommand, { version: "0.0.0" });
const id = "61146c30-3140-4309-8d27-ce54ae460a3f";
const save = ["save", "--kind", "lesson", "--title", "Build notes"];
const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);

const descriptorPath = "/.well-known/t3/environment";
const serveMemory = Effect.fnUntraced(function* (
  crossProjectMemory: boolean,
  rpc: Layer.Layer<never, never, HttpRouter.HttpRouter> = Layer.empty,
) {
  const requests: string[] = [];
  const descriptor = HttpServerResponse.jsonUnsafe({
    environmentId: "memory-cli-test",
    label: "Memory CLI test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: true, ...(crossProjectMemory && { crossProjectMemory }) },
  });
  const metadata = HttpRouter.add("*", "*", (request) => {
    requests.push(request.url);
    return Effect.succeed(
      request.url === descriptorPath ? descriptor : HttpServerResponse.empty({ status: 404 }),
    );
  });
  const server = yield* Layer.build(
    HttpRouter.serve(Layer.merge(metadata, rpc), {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
  );
  const address = Context.get(server, HttpServer.HttpServer).address;
  const port = Number(new URL(HttpServer.formatAddress(address)).port);
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const paths = yield* deriveServerPaths(baseDir, undefined);
  yield* persistServerRuntimeState({
    path: paths.serverRuntimeStatePath,
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port,
    }),
  });
  return { paths, requests, list: run(["list", "--json", "--base-dir", baseDir]) };
});

it.layer(testLayer)("t3 memory", (it) => {
  it.effect("requires explicit scope and a revision on edit, and validates policy scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "state");
      for (const [args, detail] of [
        [save, "Choose one of --global or --project <id>."],
        [
          [...save, "--global", "--project", "example"],
          "Choose one of --global or --project <id>.",
        ],
        [[...save, "--global", "--supersedes", id], "Use --supersedes and --if-revision together."],
        [
          [
            "policy",
            "set",
            "--if-revision",
            "0",
            "--project",
            "example",
            "--agents-enabled",
            "true",
          ],
          "Set policy fields for the selected scope.",
        ],
        [["update", id, "--if-revision", "1"], "Specify a field to update."],
      ] as const) {
        const error = yield* run([...args, "--base-dir", baseDir]).pipe(Effect.flip);
        assert.propertyVal(error, "detail", detail);
      }
      const missingRevision = yield* run([
        "update",
        id,
        "--title",
        "Edited",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.propertyVal(missingRevision, "_tag", "ShowHelp");
      assert.include(JSON.stringify(missingRevision), "if-revision");
      assert.isFalse(yield* fs.exists(baseDir));
    }),
  );

  it.effect("reads UTF-8 from a file or stdin and leaves an offline state directory alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stdio = yield* Stdio.Stdio;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "state");
      const file = path.join(root, "note");
      const content = "逐步运行\n检查状态";
      yield* fs.writeFileString(file, content);
      for (const args of [["--file", file], ["--file", "-"], []]) {
        const error = yield* run([
          ...save,
          "--global",
          ...args,
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(Stdio.Stdio, {
            ...stdio,
            stdin: Stream.make(new TextEncoder().encode(content)),
          }),
          Effect.flip,
        );
        assert.propertyVal(error, "_tag", "ThreadServerNotRunningError");
      }
      const read = (file: string) =>
        run([...save, "--global", "--file", file, "--base-dir", baseDir]).pipe(Effect.flip);
      yield* fs.writeFileString(file, "a".repeat(21_601));
      assert.propertyVal(
        yield* read(file),
        "detail",
        "Memory content exceeds the input size limit.",
      );
      yield* fs.writeFile(file, Uint8Array.of(0xff));
      assert.propertyVal(yield* read(file), "detail", "Memory content must be valid UTF-8.");
      assert.isFalse(yield* fs.exists(baseDir));
    }),
  );

  it.effect("checks the running server capability before opening auth storage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { paths, list, requests } = yield* serveMemory(false);
      const error = yield* Effect.flip(list);
      assert.propertyVal(
        error,
        "detail",
        "The running server does not support cross-project memory.",
      );
      assert.deepEqual(requests, [descriptorPath]);
      assert.deepEqual(yield* fs.readDirectory(paths.stateDir), ["server-runtime.json"]);
    }),
  );

  it.effect.each(["interrupted", "timed out"] as const)(
    "revokes the session and disconnects the socket when the memory call is %s",
    (stop) =>
      Effect.gen(function* () {
        const requested = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const memory = RpcGroup.make(Rpc.make(WS_METHODS.memoryList, { payload: MemoryListInput }));
        const socket = RpcServer.layerHttp({
          group: memory,
          path: "/ws",
          protocol: "websocket",
          onDisconnect: () => Deferred.succeed(closed, undefined),
        }).pipe(
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(
            memory.toLayer({
              [WS_METHODS.memoryList]: () =>
                Deferred.succeed(requested, undefined).pipe(Effect.andThen(Effect.never)),
            }),
          ),
        );
        // Spend most of the deadline before the socket opens, so its independent heartbeat cannot time out first.
        const issueTicket = stop === "timed out" ? TestClock.adjust("49 seconds") : Effect.void;
        const ticket = HttpRouter.add(
          "POST",
          "/api/auth/websocket-ticket",
          issueTicket.pipe(
            Effect.as(
              HttpServerResponse.jsonUnsafe({
                ticket: "loopback-test-ticket",
                expiresAt: "2100-01-01T00:00:00Z",
              }),
            ),
          ),
        );
        const { paths, list } = yield* serveMemory(true, Layer.merge(ticket, socket));
        const call = yield* Effect.forkChild(list);
        yield* Effect.raceFirst(
          Deferred.await(requested),
          Fiber.join(call).pipe(
            Effect.andThen(Effect.die("memory list completed before the server received it")),
          ),
        );
        using db = new NodeSqlite.DatabaseSync(paths.dbPath, { readOnly: true });
        const sessions = db.prepare(
          "SELECT subject, revoked_at IS NOT NULL AS revoked FROM auth_sessions",
        );
        assert.deepEqual(sessions.all(), [{ subject: "memory-cli", revoked: 0 }]);
        if (stop === "interrupted") yield* Fiber.interrupt(call);
        else {
          yield* TestClock.adjust("1 second");
          assert.propertyVal(yield* Fiber.join(call).pipe(Effect.flip), "_tag", "TimeoutError");
        }
        yield* Deferred.await(closed);
        assert.deepEqual(sessions.all(), [{ subject: "memory-cli", revoked: 1 }]);
      }),
  );
});
