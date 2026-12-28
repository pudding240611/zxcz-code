import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react-native";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";

export const REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL = msg("Remove queued message");

export type ActiveQueueOperation =
  | {
      readonly kind: "run";
      readonly runId: RunId;
      readonly opId: number;
      readonly environmentId: EnvironmentId;
      readonly sessionGeneration: number;
    }
  | {
      readonly kind: "resume";
      readonly opId: number;
      readonly environmentId: EnvironmentId;
      readonly sessionGeneration: number;
    };

/** Drops any operation started in an earlier environment or session generation so reconnecting never resurrects stale spinners. */
export function resolveVisibleQueueOperation(input: {
  readonly activeOp: ActiveQueueOperation | null;
  readonly connected: boolean;
  readonly environmentId: EnvironmentId;
  readonly sessionGeneration: number;
}): ActiveQueueOperation | null {
  if (!input.connected || input.activeOp === null) return null;
  return input.activeOp.environmentId === input.environmentId &&
    input.activeOp.sessionGeneration === input.sessionGeneration
    ? input.activeOp
    : null;
}

/** Returns true when an in-flight queue operation should abort because the connection dropped, switched environments, or replaced its session. */
export function shouldAbortActiveQueueOperation(input: {
  readonly activeSession: {
    readonly environmentId: EnvironmentId;
    readonly sessionGeneration: number;
  } | null;
  readonly disconnected: boolean;
  readonly environmentId: EnvironmentId;
  readonly sessionGeneration: number;
}): boolean {
  if (input.activeSession === null) return false;
  return (
    input.disconnected ||
    input.activeSession.environmentId !== input.environmentId ||
    input.activeSession.sessionGeneration !== input.sessionGeneration
  );
}

export interface ThreadQueueRowControls {
  readonly canDismiss: boolean;
  readonly canEdit: boolean;
  readonly canSend: boolean;
  readonly dismissAccessibilityLabel: string;
  readonly displayText: string;
  readonly isEditing: boolean;
}

export function resolveThreadQueueRowControls(input: {
  readonly busy: boolean;
  readonly canPromoteToSteer: boolean;
  readonly canSendNow: boolean;
  /** Server mutations cannot run while the owning environment is disconnected. */
  readonly disconnected?: boolean;
  /** Something else holds the composer, such as an open question. */
  readonly editBlocked?: boolean;
  readonly isEditing?: boolean;
  /** A guest's message keeps the guest's words; the owner can cancel it, not rewrite it. */
  readonly isGuestMessage?: boolean;
  readonly text: string;
}): ThreadQueueRowControls {
  const mutationEnabled = !input.busy && input.disconnected !== true;
  const isEditing = input.isEditing === true;

  return {
    canDismiss: mutationEnabled,
    // Re-opening the row already in the composer would reload it and throw
    // away whatever has been typed since.
    canEdit:
      !input.busy && !isEditing && input.isGuestMessage !== true && input.editBlocked !== true,
    canSend: mutationEnabled && (input.canPromoteToSteer || input.canSendNow) && !isEditing,
    dismissAccessibilityLabel: REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
    // Editing and sending keep the original text so quoted citations stay linked.
    displayText: isAttachmentOnlyBootstrapPrompt(input.text)
      ? ""
      : assistantCitationsToPlainText(
          composerFileLinksToPlainText(
            replaceComposerContextReferences(input.text, (reference) => reference.label),
          ),
        ).trim(),
    isEditing,
  };
}

export function buildCancelQueuedRunCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
}): {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly runId: RunId;
    readonly threadId: ThreadId;
  };
} {
  return {
    environmentId: input.environmentId,
    input: {
      runId: input.runId,
      threadId: input.threadId,
    },
  };
}
