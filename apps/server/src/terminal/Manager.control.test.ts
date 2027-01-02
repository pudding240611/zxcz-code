import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_TERMINAL_ID,
  TERMINAL_BRACKETED_PASTE_START,
  ThreadId,
  type TerminalAttachStreamEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

function makeHarness(options?: { readonly failResize?: () => boolean }) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logsDir = yield* fs.makeTempDirectoryScoped();
    const writes: string[] = [];
    const resizes: Array<{ cols: number; rows: number }> = [];
    const dataListeners: Array<(data: string) => void> = [];
    const onData = vi.fn<(callback: (data: string) => void) => () => void>((cb) => {
      dataListeners.push(cb);
      return () => {
        const idx = dataListeners.indexOf(cb);
        if (idx >= 0) dataListeners.splice(idx, 1);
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
              if (options?.failResize?.()) {
                throw new Error("Simulated PTY resize failure");
              }
              resizes.push({ cols, rows });
            },
            kill: () => {},
            onData,
            onExit,
          });
        },
      },
      foregroundProcessGroup: (pid) => Effect.succeed(pid),
    });

    return {
      logsDir,
      manager,
      writes,
      resizes,
      emitData: (data: string) => {
        for (const listener of dataListeners) listener(data);
      },
    };
  });
}

it.layer(Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node))), {
  excludeTestServices: true,
})("TerminalManager explicit control ownership", (it) => {
  it.effect("assigns control only to attached viewers and keeps passive opens read-only", () =>
    Effect.gen(function* () {
      const { logsDir, manager, resizes, writes } = yield* makeHarness();
      const target = {
        threadId: ThreadId.make("thread-open-control"),
        terminalId: DEFAULT_TERMINAL_ID,
      };
      const input = { ...target, cwd: logsDir, cols: 120, rows: 40 };

      const opened = yield* manager.open(input, "unattached");
      expect(opened.ownerClientId).toBeNull();
      yield* manager.resize({ ...target, cols: 100, rows: 35 }, "unattached");
      yield* manager.write({ ...target, data: "before attach" }, "unattached");
      expect(resizes.at(-1)).toEqual({ cols: 100, rows: 35 });

      const detach = yield* manager.attachStream(
        { ...input, supportsExplicitControl: true },
        () => Effect.void,
        undefined,
        "attached",
      );
      const passive = yield* manager.open(
        { ...input, env: { NEW_VAR: "value" }, cols: 80, rows: 24 },
        "unattached",
      );
      expect(passive).toMatchObject({ ownerClientId: "attached", pid: opened.pid });
      expect(resizes).toEqual([
        { cols: 120, rows: 40 },
        { cols: 100, rows: 35 },
        { cols: 120, rows: 40 },
      ]);
      yield* manager.write({ ...target, data: "from attached" }, "attached");
      expect(writes).toEqual(["before attach", "from attached"]);
      detach();
    }),
  );

  it.effect(
    "enforces owner-only write/resize, atomic claimControl handoff, and disconnect promotion",
    () =>
      Effect.gen(function* () {
        const { logsDir, manager, writes, resizes, emitData } = yield* makeHarness();
        const threadId = ThreadId.make("thread-control-1");
        const terminalId = DEFAULT_TERMINAL_ID;
        const eventsA: TerminalAttachStreamEvent[] = [];
        const eventsB: TerminalAttachStreamEvent[] = [];

        const detachA = yield* manager.attachStream(
          {
            threadId,
            terminalId,
            cwd: logsDir,
            cols: 120,
            rows: 40,
            supportsExplicitControl: true,
          },
          (event) =>
            Effect.sync(() => {
              eventsA.push(event);
            }),
          undefined,
          "viewer-a",
        );

        const snapA = eventsA.find((e) => e.type === "snapshot");
        expect(snapA?.type).toBe("snapshot");
        if (snapA?.type === "snapshot") {
          expect(snapA.snapshot.ownerClientId).toBe("viewer-a");
          expect(snapA.snapshot.viewerId).toBe("viewer-a");
        }

        yield* manager.write({ threadId, terminalId, data: "echo from-a\n" }, "viewer-a");
        yield* manager.resize({ threadId, terminalId, cols: 130, rows: 45 }, "viewer-a");
        expect(writes).toEqual(["echo from-a\n"]);
        expect(resizes.at(-1)).toEqual({ cols: 130, rows: 45 });

        const bOutputSeen = Deferred.makeUnsafe<void>();
        const detachB = yield* manager.attachStream(
          {
            threadId,
            terminalId,
            cwd: logsDir,
            cols: 80,
            rows: 24,
            supportsExplicitControl: true,
          },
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

        expect(resizes.at(-1)).toEqual({ cols: 130, rows: 45 });

        emitData("live-stream\r\n");
        yield* Deferred.await(bOutputSeen);

        // Unattached viewer cannot claim control
        yield* manager.claimControl({ threadId, terminalId }, "ghost-viewer");
        expect(resizes.at(-1)).toEqual({ cols: 130, rows: 45 });

        // B's resize and write are ignored while A is owner
        yield* manager.resize({ threadId, terminalId, cols: 80, rows: 24 }, "viewer-b");
        yield* manager.write({ threadId, terminalId, data: "echo from-b-blocked\n" }, "viewer-b");
        expect(writes).toEqual(["echo from-a\n"]);
        expect(resizes.at(-1)).toEqual({ cols: 130, rows: 45 });

        // B explicitly claims control -> atomic handoff, B's grid (80x24) is applied
        yield* manager.claimControl({ threadId, terminalId }, "viewer-b");
        expect(resizes.at(-1)).toEqual({ cols: 80, rows: 24 });
        const lastActivityA = [...eventsA].reverse().find((e) => e.type === "activity");
        const lastActivityB = [...eventsB].reverse().find((e) => e.type === "activity");
        expect(lastActivityA?.type === "activity" && lastActivityA.ownerClientId).toBe("viewer-b");
        expect(lastActivityB?.type === "activity" && lastActivityB.ownerClientId).toBe("viewer-b");

        // A's write & resize are ignored, B's succeed
        yield* manager.write({ threadId, terminalId, data: "echo from-a-blocked\n" }, "viewer-a");
        yield* manager.resize({ threadId, terminalId, cols: 140, rows: 50 }, "viewer-a");
        yield* manager.write({ threadId, terminalId, data: "echo from-b-owner\n" }, "viewer-b");
        yield* manager.resize({ threadId, terminalId, cols: 90, rows: 30 }, "viewer-b");
        expect(writes).toEqual(["echo from-a\n", "echo from-b-owner\n"]);
        expect(resizes.at(-1)).toEqual({ cols: 90, rows: 30 });

        // B disconnects -> control promotes back to A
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

        expect(resizes.at(-1)).toEqual({ cols: 140, rows: 50 });
        yield* manager.write({ threadId, terminalId, data: "echo from-a-restored\n" }, "viewer-a");
        expect(writes).toEqual(["echo from-a\n", "echo from-b-owner\n", "echo from-a-restored\n"]);

        detachA();
        yield* manager.close({ threadId, terminalId });
      }),
  );

  it.effect(
    "implicitly promotes legacy attached clients on user write while blocking their passive resize",
    () =>
      Effect.gen(function* () {
        const { logsDir, manager, writes, resizes } = yield* makeHarness();
        const threadId = ThreadId.make("thread-control-legacy");
        const terminalId = DEFAULT_TERMINAL_ID;
        const webEvents: TerminalAttachStreamEvent[] = [];

        const detachWeb = yield* manager.attachStream(
          {
            threadId,
            terminalId,
            cwd: logsDir,
            cols: 120,
            rows: 40,
            supportsExplicitControl: true,
          },
          (event) =>
            Effect.sync(() => {
              webEvents.push(event);
            }),
          undefined,
          "web-new",
        );

        // Legacy client (no supportsExplicitControl) attaches -> does NOT resize PTY
        const detachLegacy = yield* manager.attachStream(
          { threadId, terminalId, cwd: logsDir, cols: 80, rows: 24 },
          () => Effect.void,
          undefined,
          "mobile-legacy",
        );
        yield* manager.resize({ threadId, terminalId, cols: 80, rows: 24 }, "mobile-legacy");
        expect(resizes.at(-1)).toEqual({ cols: 120, rows: 40 });

        for (const data of ["\x1b[I", "\x1b[O", "\x1b[<35;2;3M", "\x1b[0n", "\x1b[0n\x1b[1;1R"]) {
          yield* manager.write({ threadId, terminalId, data }, "mobile-legacy");
        }
        yield* manager.write(
          { threadId, terminalId, data: "\x1b[MC\x22\x23", binary: true },
          "mobile-legacy",
        );
        expect(writes).toEqual([]);
        expect(resizes.at(-1)).toEqual({ cols: 120, rows: 40 });

        // Legacy client sends user write -> implicitly claims control and broadcasts to Web
        yield* manager.write({ threadId, terminalId, data: "ls\n" }, "mobile-legacy");
        expect(writes).toEqual(["ls\n"]);
        expect(resizes.at(-1)).toEqual({ cols: 80, rows: 24 });
        const latestActivity = [...webEvents].reverse().find((e) => e.type === "activity");
        expect(latestActivity?.type === "activity" && latestActivity.ownerClientId).toBe(
          "mobile-legacy",
        );

        // Web is now passive until it calls claimControl
        yield* manager.write({ threadId, terminalId, data: "blocked\n" }, "web-new");
        expect(writes).toEqual(["ls\n"]);

        const reply = "\x1b[1;1R";
        yield* manager.write({ threadId, terminalId, data: reply, reply: true }, "web-new");
        yield* manager.write({ threadId, terminalId, data: reply }, "mobile-legacy");
        expect(writes).toEqual(["ls\n", reply]);

        detachLegacy();
        detachWeb();
        yield* manager.close({ threadId, terminalId });
      }),
  );

  it.effect(
    "promotes on attachOutputStream cancellation, isolates resize errors, resets reply responder, and clears stale pastes",
    () =>
      Effect.gen(function* () {
        let shouldFailResize = false;
        const { logsDir, manager, writes } = yield* makeHarness({
          failResize: () => shouldFailResize,
        });
        const threadId = ThreadId.make("thread-control-edge");
        const terminalId = DEFAULT_TERMINAL_ID;

        const aConnected = Deferred.makeUnsafe<void>();
        const aFiber = yield* manager
          .attachOutputStream(
            {
              threadId,
              terminalId,
              cwd: logsDir,
              cols: 120,
              rows: 40,
              supportsExplicitControl: true,
            },
            "stream-a",
          )
          .pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "snapshot") Deferred.doneUnsafe(aConnected, Effect.void);
              }),
            ),
            Effect.forkScoped,
          );
        yield* Deferred.await(aConnected);

        const bEvents: TerminalAttachStreamEvent[] = [];
        const bPromoted = Deferred.makeUnsafe<void>();
        const bHandedOff = Deferred.makeUnsafe<void>();
        const detachB = yield* manager.attachStream(
          {
            threadId,
            terminalId,
            cwd: logsDir,
            cols: 90,
            rows: 30,
            supportsExplicitControl: true,
          },
          (event) =>
            Effect.sync(() => {
              bEvents.push(event);
              if (event.type === "activity" && event.ownerClientId === "stream-b") {
                Deferred.doneUnsafe(bHandedOff, Effect.void);
                Deferred.doneUnsafe(bPromoted, Effect.void);
              }
            }),
          undefined,
          "stream-b",
        );

        // Query replies: owner A's valid reply passes; invalid plain-text reply and passive B's reply drop
        yield* manager.write(
          { threadId, terminalId, data: "\u001b[?12;2$y", reply: true },
          "stream-a",
        );
        yield* manager.write(
          { threadId, terminalId, data: "not-a-reply", reply: true },
          "stream-a",
        );
        yield* manager.write(
          { threadId, terminalId, data: "\x1b[?12;2$y\n", reply: true },
          "stream-a",
        );
        yield* manager.write(
          { threadId, terminalId, data: "\u001b[?12;2$y", reply: true },
          "stream-b",
        );
        expect(writes).toEqual(["\u001b[?12;2$y"]);

        // A starts a bracketed paste; B claims control while resize throws -> handoff still broadcasts & paste is released
        yield* manager.write(
          {
            threadId,
            terminalId,
            data: `${TERMINAL_BRACKETED_PASTE_START}hello`,
            bracketedPaste: "start",
          },
          "stream-a",
        );
        shouldFailResize = true;
        yield* manager.claimControl({ threadId, terminalId }, "stream-b");
        yield* Deferred.await(bHandedOff);
        shouldFailResize = false;

        // B can immediately write and answer queries (responder was reset on handoff)
        yield* manager.write({ threadId, terminalId, data: "from-b\n" }, "stream-b");
        yield* manager.write(
          { threadId, terminalId, data: "\u001b[?12;2$y", reply: true },
          "stream-b",
        );
        expect(writes).toContain("from-b\n");
        expect(writes.filter((w) => w === "\u001b[?12;2$y")).toHaveLength(2);

        // Give control back to A, then cancel A's attachOutputStream via Fiber.interrupt -> B is promoted
        yield* manager.claimControl({ threadId, terminalId }, "stream-a");
        const promotedAfterInterrupt = Deferred.makeUnsafe<void>();
        const origPush = bEvents.push.bind(bEvents);
        bEvents.push = (...items: TerminalAttachStreamEvent[]) => {
          for (const item of items) {
            if (item.type === "activity" && item.ownerClientId === "stream-b") {
              Deferred.doneUnsafe(promotedAfterInterrupt, Effect.void);
            }
          }
          return origPush(...items);
        };

        yield* Fiber.interrupt(aFiber);
        yield* Deferred.await(promotedAfterInterrupt);

        detachB();
        yield* manager.close({ threadId, terminalId });
      }),
  );
});
