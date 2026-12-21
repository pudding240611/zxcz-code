import { msg } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { presentForceStopOutcome } from "@t3tools/client-runtime/state/thread-execution";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadShells } from "../../state/threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

/** Force stop for an agent that no longer answers Stop; shared by every place that offers it. */
export function useForceStopThread(environmentId: EnvironmentId) {
  const forceStop = useAtomCommand(orchestrationEnvironment.forceStopThread);
  const permitted = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(environmentId),
  );
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.threadForceStop === true;
  const canForceStop = permitted && supported;
  const [stoppingThreadId, setStoppingThreadId] = useState<ThreadId | null>(null);
  /** Pass the run that ignored Stop, so a Force stop left open cannot hit a newer run. */
  const forceStopThread = async (threadId: ThreadId, runId?: RunId) => {
    if (!canForceStop || stoppingThreadId !== null) return;
    setStoppingThreadId(threadId);
    const result = await forceStop({
      environmentId,
      input: runId === undefined ? { threadId } : { threadId, runId },
    });
    setStoppingThreadId(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Could not force stop the agent")),
        description: thrownErrorMessage(error, m) ?? undefined,
      });
      return;
    }
    const holderId = result.value.remoteStop?.writerLockHolderThreadId ?? null;
    const writerLockHolderTitle =
      holderId !== null && holderId !== threadId
        ? (appAtomRegistry.get(
            environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, holderId)),
          )?.title ?? null)
        : null;
    const notice = presentForceStopOutcome(
      { threadId, result: result.value, writerLockHolderTitle },
      m,
    );
    if (notice !== null) {
      toastManager.add({
        type: notice.tone,
        title: notice.title,
        ...(notice.description === undefined ? {} : { description: notice.description }),
      });
    }
  };
  return { canForceStop, stoppingThreadId, forceStopThread };
}
