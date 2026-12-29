import { ComposerContextId, EnvironmentId, RunId } from "@t3tools/contracts";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadQueueRowControls,
  resolveVisibleQueueOperation,
  shouldAbortActiveQueueOperation,
} from "./threadQueueControlPresentation";

describe("threadQueueControlPresentation", () => {
  it.each([
    { busy: false, isEditing: false, expected: true },
    { busy: true, isEditing: false, expected: false },
    { busy: false, isEditing: true, expected: false },
  ])(
    "gates sending a stopped thread's queued message with $busy busy and $isEditing editing",
    ({ busy, isEditing, expected }) => {
      const controls = resolveThreadQueueRowControls({
        busy,
        isEditing,
        canPromoteToSteer: false,
        canSendNow: true,
        text: "Queued message",
      });

      expect(controls.canSend).toBe(expected);
    },
  );

  it("shows an assistant quote as its quoted text", () => {
    const href = formatAssistantCitationHref({
      version: 1,
      environmentId: "environment:test" as never,
      threadId: "thread:test" as never,
      messageId: "message:assistant" as never,
      text: "Retry the sync after the lock clears.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
    });
    const controls = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      text: `[Assistant quote](${href}) Can we add a backoff here?`,
    });

    expect(controls.displayText).toBe(
      "Retry the sync after the lock clears. Can we add a backoff here?",
    );
  });

  it("shows context chips by their labels", () => {
    const environment = formatComposerContextReference({
      kind: "environment",
      contextId: ComposerContextId.make("environment_mac"),
      label: "MacBook",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: ComposerContextId.make("report"),
      label: "report.pdf",
    });
    const image = formatComposerContextReference({
      kind: "image",
      contextId: ComposerContextId.make("screenshot"),
      label: "screenshot.png",
    });

    expect(
      resolveThreadQueueRowControls({
        busy: false,
        canPromoteToSteer: true,
        canSendNow: false,
        text: `Check ${environment} for ${file} ${image} `,
      }).displayText,
    ).toBe("Check MacBook for report.pdf screenshot.png");
  });

  it("keeps the row already open in the composer from being reopened or steered", () => {
    const editing = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isEditing: true,
      text: "Being edited",
    });

    expect(editing.isEditing).toBe(true);
    expect(editing.canEdit).toBe(false);
    expect(editing.canSend).toBe(false);
    expect(editing.canDismiss).toBe(true);
  });

  it("lets the owner cancel a guest's queued message but not rewrite it", () => {
    const guest = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isGuestMessage: true,
      text: "Why?",
    });

    expect(guest.canEdit).toBe(false);
    expect(guest.canDismiss).toBe(true);
  });

  it("disables server mutations while disconnected but still allows local editing", () => {
    const controls = resolveThreadQueueRowControls({
      busy: false,
      disconnected: true,
      canPromoteToSteer: true,
      canSendNow: true,
      text: "Queued while offline",
    });

    expect(controls.canSend).toBe(false);
    expect(controls.canDismiss).toBe(false);
    expect(controls.canEdit).toBe(true);
  });

  it("aborts and hides an unsettled queue operation when sessionGeneration advances without rendering a disconnected frame", () => {
    const environmentId = EnvironmentId.make("env-1");
    const staleOp = {
      kind: "run" as const,
      runId: RunId.make("run-1"),
      opId: 1,
      environmentId,
      sessionGeneration: 1,
    };
    const activeSession = { environmentId, sessionGeneration: 1 };
    // Active in session generation 1 while connected.
    expect(
      resolveVisibleQueueOperation({
        activeOp: staleOp,
        connected: true,
        environmentId,
        sessionGeneration: 1,
      }),
    ).toEqual(staleOp);
    expect(
      shouldAbortActiveQueueOperation({
        activeSession,
        disconnected: false,
        environmentId,
        sessionGeneration: 1,
      }),
    ).toBe(false);

    // Fast disconnect + reconnect between React frames increments sessionGeneration 1 -> 2 while connected stays true.
    const controller = new AbortController();
    if (
      shouldAbortActiveQueueOperation({
        activeSession,
        disconnected: false,
        environmentId,
        sessionGeneration: 2,
      })
    ) {
      controller.abort();
    }
    expect(controller.signal.aborted).toBe(true);
    expect(
      resolveVisibleQueueOperation({
        activeOp: staleOp,
        connected: true,
        environmentId,
        sessionGeneration: 2,
      }),
    ).toBeNull();

    // A new operation started in session generation 2 is visible.
    const freshOp = {
      kind: "resume" as const,
      opId: 2,
      environmentId,
      sessionGeneration: 2,
    };
    expect(
      resolveVisibleQueueOperation({
        activeOp: freshOp,
        connected: true,
        environmentId,
        sessionGeneration: 2,
      }),
    ).toEqual(freshOp);
  });
});
