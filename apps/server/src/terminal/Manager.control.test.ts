import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID, ThreadId, type TerminalAttachStreamEvent } from "@t3tools/contracts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { expect, vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.layer(Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node))), {
  excludeTestServices: true,
})("TerminalManager explicit control ownership", (it) => {
  it.effect(
    "enforces owner-only write/resize, atomic claimControl handoff, and disconnect promotion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const logsDir = yield* fs.makeTempDirectoryScoped();
        const writes: string[] = [];
        const resizes: Array<{ cols: number; rows: number }> = [];
        let emitData: ((data: string) => void) | null = null;
        const onData = vi.fn<(callback: (data: string) => void) => () => void>((cb) => {
          emitData = cb;
          return () => {
            if (emitData === cb) emitData = null;
          };
        });
        const onExit = vi.fn<
          (callback: (event: { exitCode: number; signal: number | null }) => void) => () => void
        >(() => () => {});

        const manager = yield* makeWithOptions({
          logsDir,
          ptyAdapter: {
            spawn: (input) => {
              resizes.push({ cols: input.cols, rows: input.rows });
              return Effect.succeed({
                pid: 9100,
                write: (data) => {
                  writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
                },
                resize: (cols, rows) => {
                  resizes.push({ cols, rows });
                },
                kill: () => {},
                onData,
                onExit,
              });
            },
          },
          foregroundProcessGroup: (pid) => Effect.succeed(pid),
          resolveShell: () =>
            Effect.succeed(new SpawnExecutableResolution({ executable: "/bin/sh", args: [] })),
        });

        const threadId = ThreadId.make("thread-control-1");
        const terminalId = DEFAULT_TERMINAL_ID;
        const eventsA: TerminalAttachStreamEvent[] = [];
        const eventsB: TerminalAttachStreamEvent[] = [];

        const detachA = yield* manager.attachStream(
          { threadId, terminalId, cwd: logsDir, cols: 120, rows: 40 },
          (event) =>
            Effect.sync(() => {
              eventsA.push(event);
            }),
          undefined,
          "viewer-a",
        );

        // Client A is first attached -> becomes owner
        const snapA = eventsA.find((e) => e.type === "snapshot");
        expect(snapA?.type).toBe("snapshot");
        if (snapA?.type === "snapshot") {
          expect(snapA.snapshot.ownerClientId).toBe("viewer-a");
          expect(snapA.snapshot.viewerId).toBe("viewer-a");
        }

        // Client A can write and resize
        yield* manager.write({ threadId, terminalId, data: "echo from-a\n" }, "viewer-a");
        yield* manager.resize({ threadId, terminalId, cols: 130, rows: 45 }, "viewer-a");
        expect(writes).toEqual(["echo from-a\n"]);
        expect(resizes.at(-1)).toEqual({ cols: 130, rows: 45 });

        // Client B attaches -> passive read-only mirror, does NOT steal ownership or resize PTY
        const bOutputSeen = Deferred.makeUnsafe<void>();
        const detachB = yield* manager.attachStream(
          { threadId, terminalId, cwd: logsDir, cols: 80, rows: 24 },
          (event) =>
            Effect.sync(() => {
              eventsB.push(event);
              if (event.type === "output" && event.data.includes("live-stream")) {
                Deferred.doneUnsafe(bOutputSeen, Effect.void);
              }
            }),
          undefined,
          "viewer-b",
        );

        const snapB = eventsB.find((e) => e.type === "snapshot");
        expect(snapB?.type).toBe("snapshot");
        if (snapB?.type === "snapshot") {
          expect(snapB.snapshot.ownerClientId).toBe("viewer-a");
          expect(snapB.snapshot.viewerId).toBe("viewer-b");
        }

        // PTY size was NOT altered by B attaching
        expect(resizes.at(-1)).toEqual({ cols: 130, rows: 45 });

        // B receives live output stream
        emitData?.("live-stream\r\n");
        yield* Deferred.await(bOutputSeen);

        // B's resize and write are ignored while A is owner
        yield* manager.resize({ threadId, terminalId, cols: 80, rows: 24 }, "viewer-b");
        yield* manager.write({ threadId, terminalId, data: "echo from-b-blocked\n" }, "viewer-b");
        expect(writes).toEqual(["echo from-a\n"]);
        expect(resizes.at(-1)).toEqual({ cols: 130, rows: 45 });

        // B explicitly claims control -> atomic handoff, B's grid (80x24) is applied, A becomes passive
        yield* manager.claimControl({ threadId, terminalId }, "viewer-b");
        expect(resizes.at(-1)).toEqual({ cols: 80, rows: 24 });
        const lastActivityA = [...eventsA].reverse().find((e) => e.type === "activity");
        const lastActivityB = [...eventsB].reverse().find((e) => e.type === "activity");
        expect(lastActivityA?.type === "activity" && lastActivityA.ownerClientId).toBe("viewer-b");
        expect(lastActivityB?.type === "activity" && lastActivityB.ownerClientId).toBe("viewer-b");

        // Now A's write & resize are ignored, while B's write & resize succeed
        yield* manager.write({ threadId, terminalId, data: "echo from-a-blocked\n" }, "viewer-a");
        yield* manager.resize({ threadId, terminalId, cols: 140, rows: 50 }, "viewer-a");
        yield* manager.write({ threadId, terminalId, data: "echo from-b-owner\n" }, "viewer-b");
        yield* manager.resize({ threadId, terminalId, cols: 90, rows: 30 }, "viewer-b");
        expect(writes).toEqual(["echo from-a\n", "echo from-b-owner\n"]);
        expect(resizes.at(-1)).toEqual({ cols: 90, rows: 30 });

        // B disconnects -> control automatically promotes back to surviving client A
        const promotedToA = Deferred.makeUnsafe<void>();
        const origPush = eventsA.push.bind(eventsA);
        eventsA.push = (...items: TerminalAttachStreamEvent[]) => {
          for (const item of items) {
            if (item.type === "activity" && item.ownerClientId === "viewer-a") {
              Deferred.doneUnsafe(promotedToA, Effect.void);
            }
          }
          return origPush(...items);
        };

        detachB();
        yield* Deferred.await(promotedToA);

        // A's saved grid (140x50) was applied on promotion and A can write again
        expect(resizes.at(-1)).toEqual({ cols: 140, rows: 50 });
        yield* manager.write({ threadId, terminalId, data: "echo from-a-restored\n" }, "viewer-a");
        expect(writes).toEqual(["echo from-a\n", "echo from-b-owner\n", "echo from-a-restored\n"]);

        detachA();
        yield* manager.close({ threadId, terminalId });
      }),
  );
});
