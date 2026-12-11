import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  connectLinkedEnvironment,
  linkedThreadControlFailure,
  linkedThreadControlRestrictionNotice,
  type LinkedThreadControlFailure,
  type LinkedThreadOpen,
  resolveLinkedThreadOpen,
} from "@t3tools/client-runtime/linked-thread";
import type {
  EnvironmentId,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useState } from "react";

import type { TurnItemSource } from "../components/chat/timelineRowContext";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { connectPairing, reachesEnvironment } from "../connection/onboarding";
import { openLinkedThreadRead } from "../lib/sideChatPane";
import type { LinkedThreadSurface } from "../linkedThreadSurface";
import { buildThreadRouteParams } from "../threadRoutes";
import { useEnvironment } from "./environments";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

/**
 * How a click opens a thread `panelRef` says is on a linked environment: in place when this client
 * is connected there, else read-only through `panelRef`'s environment, in its right panel or on
 * the main screen as the click asks. A saved environment whose link is gone opens in place.
 */
export function useLinkedThreadOpener(
  panelRef: ScopedThreadRef,
  thread:
    | {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly label: string;
      }
    | undefined,
  title: string | null,
): {
  readonly mode: Exclude<LinkedThreadOpen, "unavailable">;
  readonly open: (intent: SideThreadOpenIntent) => void;
} | null {
  const navigate = useNavigate();
  const viaEnvironmentId = panelRef.environmentId;
  const own = useEnvironment(thread?.environmentId ?? null);
  const connected = own?.connection.phase === "connected";
  const links = useLinkedEnvironments(
    thread === undefined || connected ? null : viaEnvironmentId,
    thread?.environmentId,
  );
  if (thread === undefined) return null;
  const resolved = resolveLinkedThreadOpen({
    environmentId: thread.environmentId,
    viaEnvironmentId,
    own: own === null ? undefined : { connected },
    linked: links.has(thread.environmentId),
  });
  const mode = resolved === "direct" ? "direct" : "linked";
  return {
    mode,
    open: (intent) => {
      if (mode === "linked") {
        openLinkedThreadRead({
          panelRef,
          target: {
            viaEnvironmentId,
            environmentId: thread.environmentId,
            threadId: thread.threadId,
            label: own?.label ?? thread.label,
            title,
          },
          intent,
          navigate,
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.threadId)),
      });
    },
  };
}

type TabKey = readonly [
  /** Null on the main screen, where no tab shows the title. */
  panelEnvironmentId: EnvironmentId | null,
  panelThreadId: ThreadId | null,
  surfaceId: string,
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
];

const targetOf = (
  surface: Pick<LinkedThreadSurface, "viaEnvironmentId" | "environmentId" | "threadId">,
) => ({
  environmentId: surface.viaEnvironmentId,
  input: { environmentId: surface.environmentId, threadId: surface.threadId },
});

/** One tab's subscription, which also keeps the tab's title to the thread's own. */
const tabViewAtom = Atom.family((key: string) => {
  const [panelEnvironmentId, panelThreadId, surfaceId, viaEnvironmentId, environmentId, threadId] =
    JSON.parse(key) as TabKey;
  const panelRef =
    panelEnvironmentId === null || panelThreadId === null
      ? null
      : scopeThreadRef(panelEnvironmentId, panelThreadId);
  const view = peerLinkEnvironment.threadView(
    targetOf({ viaEnvironmentId, environmentId, threadId }),
  );
  return Atom.readable(
    (get) => {
      const live = get(view);
      const title = AsyncResult.getOrElse(live, () => null)?.thread.projection?.thread.title;
      if (title && panelRef !== null) {
        useRightPanelStore.getState().setLinkedThreadTitle(panelRef, surfaceId, title);
      }
      return live;
    },
    (refresh) => refresh(view),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`linked-thread-tab-view:${key}`));
});

/**
 * The thread of `surface`, streamed through the environment that links to it, for the tab in
 * `panelRef`'s panel or, with null, the main screen. The stream runs only while `visible`; what
 * it last showed stays.
 */
export function useLinkedThreadView(
  panelRef: ScopedThreadRef | null,
  surface: Pick<LinkedThreadSurface, "id" | "viaEnvironmentId" | "environmentId" | "threadId">,
  visible: boolean,
) {
  const key: TabKey = [
    panelRef?.environmentId ?? null,
    panelRef?.threadId ?? null,
    surface.id,
    surface.viaEnvironmentId,
    surface.environmentId,
    surface.threadId,
  ];
  const live = useEnvironmentQuery(visible ? tabViewAtom(JSON.stringify(key)) : null);
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(targetOf(surface)));
  return {
    view,
    /** Why the stream is not running: it ended, or it waits to ask again. */
    error: live.failure ?? view?.error ?? null,
    /** Asks again now. */
    retry: live.refresh,
  };
}

/** A linked environment the add-environment dialog opens for, with what is known about it filled in. */
export interface AddEnvironmentPrefill {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly host: string | null;
}

export const addEnvironmentPrefillAtom = Atom.make<AddEnvironmentPrefill | null>(null).pipe(
  Atom.withLabel("add-environment-prefill"),
);

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string }
  /** The user pairs with a code of their own; `prefill` reopens the dialog for it. */
  | { readonly phase: "manual"; readonly prefill: AddEnvironmentPrefill };

// Kept like the tab's reads, so the tab still says what happened after a visit to Settings.
const linkedEnvironmentConnectAtom = Atom.family((key: string) =>
  Atom.make<LinkedEnvironmentConnectState>({ phase: "idle" }).pipe(
    Atom.setIdleTTL(5 * 60_000),
    Atom.withLabel(`linked-environment-connect:${key}`),
  ),
);

/**
 * Connects this client to the environment `surface`'s thread lives in. One step when the linking
 * environment can get a pairing for this client: the thread then opens there, in place of the
 * read-only view. Otherwise the add-environment dialog opens for that machine. `panelRef` is the
 * thread whose panel shows the read, or null on the main screen.
 */
export function useConnectLinkedEnvironment(
  panelRef: ScopedThreadRef | null,
  surface: LinkedThreadSurface,
) {
  const navigate = useNavigate();
  const router = useRouter();
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(surface.viaEnvironmentId),
  );
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairing, quiet);
  const [state, setState] = useAtom(
    linkedEnvironmentConnectAtom(
      `${panelRef === null ? "main" : scopedThreadKey(panelRef)}:${surface.id}`,
    ),
  );
  const addWithCode = (prefill: AddEnvironmentPrefill) => {
    setPrefill(prefill);
    void navigate({ to: "/settings/connections" });
  };
  const connect = async () => {
    setState({ phase: "connecting" });
    const startedOn = router.state.location.href;
    let tabClosed = false;
    // A tab can close and reopen with the same ID while pairing is in flight.
    const stopWatchingTab =
      panelRef === null
        ? undefined
        : useRightPanelStore.subscribe((state) => {
            const { surfaces } = selectThreadRightPanelState(state.byThreadKey, panelRef);
            if (!surfaces.some((tab) => tab.id === surface.id)) tabClosed = true;
          });
    // Pairing takes a moment; a user who has gone elsewhere since is not moved again.
    const stayed = () => !tabClosed && router.state.location.href === startedOn;
    const outcome = await connectLinkedEnvironment({
      label: surface.label,
      requestPairing: async () => {
        // Without it the linking environment refuses; the user can still pair by hand.
        if (!mayPair) return null;
        const result = await requestPairing({
          environmentId: surface.viaEnvironmentId,
          input: { environmentId: surface.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: surface.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          host,
          pairingCode,
          expectedEnvironmentId: surface.environmentId,
        });
        return result._tag === "Success";
      },
    }).finally(stopWatchingTab);
    if (outcome.type === "unreachable") {
      setState({ phase: "unreachable", label: outcome.label });
      return outcome;
    }
    if (outcome.type === "connected") {
      setState({ phase: "idle" });
      if (tabClosed) return outcome;
      // The thread opens where every thread on a connected environment does, so its tab is done.
      if (panelRef !== null) useRightPanelStore.getState().closeSurface(panelRef, surface.id);
      if (!stayed()) return outcome;
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(surface.environmentId, surface.threadId)),
        // The read-only page has nothing left to go back to.
        replace: panelRef === null,
      });
      return outcome;
    }
    const prefill = {
      environmentId: surface.environmentId,
      label: outcome.label,
      host: outcome.host,
    };
    setState({ phase: "manual", prefill });
    if (stayed()) addWithCode(prefill);
    return outcome;
  };
  return { state, connect, addWithCode };
}

/** Where a linked thread's expanded rows read an item in full: through the linking environment. */
export const linkedThreadItemSource = (
  target: Pick<LinkedThreadSurface, "viaEnvironmentId" | "environmentId">,
): TurnItemSource => ({
  detail: (input) =>
    peerLinkEnvironment.threadItem({
      environmentId: target.viaEnvironmentId,
      input: { environmentId: target.environmentId, ...input },
    }),
});

/**
 * Interactive control over a linked environment's thread (send, stop, and pending
 * approval/question responses), gated by permission on the linking environment and server
 * capability negotiation.
 */
export function useLinkedThreadControl(
  surface: Pick<LinkedThreadSurface, "viaEnvironmentId" | "environmentId" | "threadId" | "label">,
  active = true,
  liveRevision?: string,
) {
  const m = useMessages();
  const viaEnv = useEnvironment(surface.viaEnvironmentId);
  const via = viaEnv?.label ?? "this environment";
  const maySend = useAtomValue(
    peerLinkEnvironment.threadSend.permissionAtom(surface.viaEnvironmentId),
  );
  const mayInterrupt = useAtomValue(
    peerLinkEnvironment.threadInterrupt.permissionAtom(surface.viaEnvironmentId),
  );
  const mayRespond = useAtomValue(
    peerLinkEnvironment.threadRespond.permissionAtom(surface.viaEnvironmentId),
  );
  const viaSupportsControl =
    viaEnv?.serverConfig?.environment.capabilities.linkThreadControl === true;
  const viaSupportsControlState =
    viaEnv?.serverConfig?.environment.capabilities.linkThreadControlState === true;
  const localEligible = viaSupportsControl && maySend && mayInterrupt && mayRespond;
  const controlStateQuery = useEnvironmentQuery(
    active && localEligible && viaSupportsControlState
      ? peerLinkEnvironment.threadControlState({
          environmentId: surface.viaEnvironmentId,
          input: {
            environmentId: surface.environmentId,
            threadId: surface.threadId,
            ...(liveRevision === undefined ? {} : { revision: liveRevision }),
          },
        })
      : null,
  );
  const availability = controlStateQuery.data;
  const controlStateFailed = viaSupportsControlState && controlStateQuery.failure !== null;
  const restriction: LinkedThreadControlFailure | null = controlStateFailed
    ? {
        ...linkedThreadControlFailure(controlStateQuery.failure, { via, label: surface.label }, m),
        blocksControl: true,
        retryable: true,
      }
    : availability !== null
      ? linkedThreadControlRestrictionNotice(availability, { via, label: surface.label }, m)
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
            label: surface.label,
          },
          { via, label: surface.label },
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
  const errorScopeKey = `${surface.viaEnvironmentId}:${surface.environmentId}:${surface.threadId}:${liveRevision ?? ""}:${availability?.canSend ?? "pending"}:${availability?.canAnswerQuestions ?? "pending"}:${availability?.reason ?? "none"}`;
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
    const failure = linkedThreadControlFailure(error, { via, label: surface.label }, m);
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
      environmentId: surface.viaEnvironmentId,
      input: {
        environmentId: surface.environmentId,
        threadId: surface.threadId,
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
      environmentId: surface.viaEnvironmentId,
      input: {
        environmentId: surface.environmentId,
        threadId: surface.threadId,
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
      environmentId: surface.viaEnvironmentId,
      input: {
        environmentId: surface.environmentId,
        threadId: surface.threadId,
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
