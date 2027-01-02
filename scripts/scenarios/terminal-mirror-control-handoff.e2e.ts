import { DEFAULT_TERMINAL_ID, ThreadId, type TerminalSessionSnapshot } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Focusing a terminal mirror leaves control with its owner",
  WEB,
  async ({ t3, app, screen }) => {
    const cwd = await t3.project("demo");
    const thread = await t3.thread({ project: cwd, title: "Shared terminal", messages: ["hello"] });
    const target = { threadId: ThreadId.make(thread.threadId), terminalId: DEFAULT_TERMINAL_ID };
    const origin = app.baseUrl ?? "";

    await runPromise(
      Effect.gen(function* () {
        const opener = yield* rpcClient(T3_HOME, origin);
        yield* opener["terminal.open"]({ ...target, cwd });
      }).pipe(Effect.scoped),
    );

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        const attached = yield* Deferred.make<TerminalSessionSnapshot>();
        const handoff = yield* Deferred.make<string>();
        let viewerId: string | undefined;
        yield* client["terminal.attach"]({
          ...target,
          cwd,
          cols: 120,
          rows: 40,
          supportsExplicitControl: true,
        }).pipe(
          Stream.runForEach((event) => {
            if (event.type === "snapshot") {
              viewerId = event.snapshot.viewerId;
              return Deferred.succeed(attached, event.snapshot).pipe(Effect.asVoid);
            }
            if (
              event.type === "activity" &&
              event.ownerClientId &&
              viewerId &&
              event.ownerClientId !== viewerId
            ) {
              return Deferred.succeed(handoff, event.ownerClientId).pipe(Effect.asVoid);
            }
            return Effect.void;
          }),
          Effect.forkScoped,
        );
        const snapshot = yield* Deferred.await(attached);

        yield* Effect.promise(async () => {
          await t3.open(thread);
          await screen.getByRole("button", "Toggle terminal drawer").tap();
          const terminal = screen.getByLabel("Terminal input");
          await terminal.focus();
          const takeControl = screen.getByRole("button", "Take control");
          await expect(terminal).toHaveAttribute("readonly", "");
          await takeControl.waitFor();
          await app.screenshot("terminal-mirror");
          await takeControl.tap();
          await expect(takeControl).toBeHidden();
          expect(await terminal.getAttribute("readonly")).toBeNull();
        });
        expect(snapshot.viewerId).toBeTruthy();
        expect(snapshot.ownerClientId).toBe(snapshot.viewerId);
        yield* Deferred.await(handoff);
      }).pipe(Effect.scoped),
    );
  },
);
