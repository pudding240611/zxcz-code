import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  connectLinkedEnvironment,
  linkedThreadControlFailure,
  linkedThreadControlRestrictionNotice,
  type LinkedThreadControlFailure,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useMessages } from "gt-react-native";
import { useState } from "react";

import { connectPairingUrl, reachesEnvironment } from "../connection/onboarding";
import { linkedEnvironmentPrefillAtom } from "../features/connection/linkedEnvironmentPrefill";
import { buildPairingUrl } from "../features/connection/pairing";
import { useEnvironments } from "./environments";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

/**
 * What places a delegated task's thread: this app's own connections, and the links `environmentId`
 * holds. Links are listed only while a task runs somewhere this app is not connected to.
 */
export function useLinkedThreadReach(
  environmentId: EnvironmentId,
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">>,
) {
  const { presentationById } = useEnvironments();
  const ownConnection = (id: EnvironmentId) => {
    const own = presentationById.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const remote = subagents.flatMap((subagent) =>
    subagent.childThreadId === null &&
    subagent.remoteChild !== undefined &&
    ownConnection(subagent.remoteChild.environmentId)?.connected !== true
      ? [subagent.remoteChild.environmentId]
      : [],
  );
  const links = useLinkedEnvironments(remote.length > 0 ? environmentId : null, remote);
  return { ownConnection, isLinked: (id: EnvironmentId) => links.has(id) };
}

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string };

/**
 * Connects this app to the environment `target` lives in. One step when the linking environment
 * can get a pairing for this app; otherwise the caller opens the add-environment screen, which
 * reads what was learned about the machine.
 */
export function useConnectLinkedEnvironment(target: LinkedThreadTarget) {
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(target.viaEnvironmentId),
  );
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairingUrl, quiet);
  const [state, setState] = useState<LinkedEnvironmentConnectState>({ phase: "idle" });
  const connect = async () => {
    setState({ phase: "connecting" });
    const outcome = await connectLinkedEnvironment({
      label: target.label,
      requestPairing: async () => {
        // Without it the linking environment refuses; the user can still pair by hand.
        if (!mayPair) return null;
        const result = await requestPairing({
          environmentId: target.viaEnvironmentId,
          input: { environmentId: target.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: target.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          pairingUrl: buildPairingUrl(host, pairingCode),
          expectedEnvironmentId: target.environmentId,
        });
        return result._tag === "Success";
      },
    });
    setState(
      outcome.type === "unreachable"
        ? { phase: "unreachable", label: outcome.label }
        : { phase: "idle" },
    );
    if (outcome.type === "manual") {
      setPrefill({ environmentId: target.environmentId, label: outcome.label, host: outcome.host });
    }
    return outcome;
  };
  return { state, connect };
}

/**
 * The thread of `target`, streamed through the environment that links to it. The stream runs only
 * while `active`; what it last showed stays, so coming back to the screen shows it at once.
 */
export function useLinkedThreadView(target: LinkedThreadTarget, active: boolean) {
  const viewTarget = {
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  };
  const live = useEnvironmentQuery(active ? peerLinkEnvironment.threadView(viewTarget) : null);
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  return {
    view,
    /** Why the stream is not running: it ended, or it waits to ask again. */
    error: live.failure ?? view?.error ?? null,
    /** Asks again now. */
    retry: live.refresh,
  };
}

/**
 * Interactive control over a linked environment's thread (send, stop, and pending
 * approval/question responses), gated by permission on the linking environment and server
 * capability negotiation.
 */
export function useLinkedThreadControl(
  target: LinkedThreadTarget,
  active = true,
  liveRevision?: string,
) {
  const m = useMessages();
  const { environments } = useEnvironments();
  const viaEnv = environments.find(
    (environment) => environment.environmentId === target.viaEnvironmentId,
  );
  const via = viaEnv?.label ?? "this environment";
  const maySend = useAtomValue(
    peerLinkEnvironment.threadSend.permissionAtom(target.viaEnvironmentId),
  );
  const mayInterrupt = useAtomValue(
    peerLinkEnvironment.threadInterrupt.permissionAtom(target.viaEnvironmentId),
  );
  const mayRespond = useAtomValue(
    peerLinkEnvironment.threadRespond.permissionAtom(target.viaEnvironmentId),
  );
  const viaSupportsControl =
    viaEnv?.serverConfig?.environment.capabilities.linkThreadControl === true;
  const viaSupportsControlState =
    viaEnv?.serverConfig?.environment.capabilities.linkThreadControlState === true;
  const localEligible = viaSupportsControl && maySend && mayInterrupt && mayRespond;
  const controlStateQuery = useEnvironmentQuery(
    active && localEligible && viaSupportsControlState
      ? peerLinkEnvironment.threadControlState({
          environmentId: target.viaEnvironmentId,
          input: {
            environmentId: target.environmentId,
            threadId: target.threadId,
            ...(liveRevision === undefined ? {} : { revision: liveRevision }),
          },
        })
      : null,
  );
  const availability = controlStateQuery.data;
  const controlStateFailed = viaSupportsControlState && controlStateQuery.failure !== null;
  const restriction: LinkedThreadControlFailure | null = controlStateFailed
    ? {
        ...linkedThreadControlFailure(controlStateQuery.failure, { via, label: target.label }, m),
        blocksControl: true,
        retryable: true,
      }
    : availability !== null
      ? linkedThreadControlRestrictionNotice(availability, { via, label: target.label }, m)
      : null;
  const canControl =
    localEligible &&
    !controlStateFailed &&
    (!viaSupportsControlState || (availability !== null && availability.canSend));
  const canInterrupt =
    localEligible &&
    !controlStateFailed &&
    (!viaSupportsControlState || (availability !== null && availability.canInterrupt));
  const canApprove = canControl && (availability === null || availability.canApprove);
  const canAnswerQuestions =
    canControl && (availability === null || availability.canAnswerQuestions);
  const questionRestriction =
    canControl && !canAnswerQuestions
      ? linkedThreadControlRestrictionNotice(
          {
            canSend: false,
            canInterrupt,
            canApprove: false,
            canAnswerQuestions: false,
            reason: "mode_limited",
            label: target.label,
          },
          { via, label: target.label },
          m,
        )
      : null;

  const quiet = { reportFailure: false, reportDefect: false } as const;
  const sendCmd = useAtomCommand(peerLinkEnvironment.threadSend, quiet);
  const interruptCmd = useAtomCommand(peerLinkEnvironment.threadInterrupt, quiet);
  const respondCmd = useAtomCommand(peerLinkEnvironment.threadRespond, quiet);
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [respondingRequestId, setRespondingRequestId] = useState<RuntimeRequestId | null>(null);
  const errorScopeKey = `${target.viaEnvironmentId}:${target.environmentId}:${target.threadId}:${liveRevision ?? ""}:${availability?.canSend ?? "pending"}:${availability?.canAnswerQuestions ?? "pending"}:${availability?.reason ?? "none"}`;
  const [controlErrorState, setControlErrorState] = useState<{
    readonly key: string;
    readonly failure: LinkedThreadControlFailure;
  } | null>(null);
  const rawControlError =
    controlErrorState !== null && controlErrorState.key === errorScopeKey
      ? controlErrorState.failure
      : null;
  const controlError =
    rawControlError !== null && availability?.canSend === true
      ? { ...rawControlError, blocksControl: false }
      : rawControlError;

  const recordFailure = (error: unknown) => {
    const failure = linkedThreadControlFailure(error, { via, label: target.label }, m);
    setControlErrorState({ key: errorScopeKey, failure });
    if (failure.blocksControl && viaSupportsControlState) {
      controlStateQuery.refresh();
    }
  };

  const send = async (message: string): Promise<boolean> => {
    const trimmed = message.trim();
    if (!trimmed || !canControl || sending) return false;
    setSending(true);
    setControlErrorState(null);
    const result = await sendCmd({
      environmentId: target.viaEnvironmentId,
      input: {
        environmentId: target.environmentId,
        threadId: target.threadId,
        message: trimmed,
      },
    }).finally(() => setSending(false));
    if (result._tag === "Success") return true;
    recordFailure(Cause.squash(result.cause));
    return false;
  };

  const interrupt = async (): Promise<boolean> => {
    if (!canInterrupt || interrupting) return false;
    setInterrupting(true);
    setControlErrorState(null);
    const result = await interruptCmd({
      environmentId: target.viaEnvironmentId,
      input: {
        environmentId: target.environmentId,
        threadId: target.threadId,
      },
    }).finally(() => setInterrupting(false));
    if (result._tag === "Success") return true;
    recordFailure(Cause.squash(result.cause));
    return false;
  };

  const respond = async (input: {
    readonly requestId: RuntimeRequestId;
    readonly decision?: ProviderApprovalDecision;
    readonly feedback?: string;
    readonly answers?: ProviderUserInputAnswers;
  }): Promise<boolean> => {
    if (!canControl || respondingRequestId !== null) return false;
    if (input.decision !== undefined && !canApprove) return false;
    if (input.answers !== undefined && !canAnswerQuestions) return false;
    setRespondingRequestId(input.requestId);
    setControlErrorState(null);
    const result = await respondCmd({
      environmentId: target.viaEnvironmentId,
      input: {
        environmentId: target.environmentId,
        threadId: target.threadId,
        requestId: input.requestId,
        ...(input.decision === undefined ? {} : { decision: input.decision }),
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
        ...(input.answers === undefined ? {} : { answers: input.answers }),
      },
    }).finally(() => setRespondingRequestId(null));
    if (result._tag === "Success") return true;
    recordFailure(Cause.squash(result.cause));
    return false;
  };

  return {
    canControl,
    canInterrupt,
    canApprove,
    canAnswerQuestions,
    questionRestriction,
    restriction,
    retryControlState: controlStateQuery.refresh,
    sending,
    interrupting,
    respondingRequestId,
    controlError,
    dismissError: () => setControlErrorState(null),
    send,
    interrupt,
    respond,
  };
}
