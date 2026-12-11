import {
  isLinkedThreadWorking,
  linkedThreadControlRevision,
  linkedThreadFailure,
  type LinkedThreadControlFailure,
} from "@t3tools/client-runtime/linked-thread";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  derivePendingThreadRequests,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpIcon, EyeIcon, PlugIcon, SquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { type LinkedThreadSurface, linkedThreadTitle } from "../../linkedThreadSurface";
import { useEnvironment } from "../../state/environments";
import {
  linkedThreadItemSource,
  useConnectLinkedEnvironment,
  useLinkedThreadControl,
  useLinkedThreadView,
} from "../../state/linkedThreadView";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import { ComposerSurface } from "./ComposerSurface";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "./ReadOnlyComposerBar";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";
import { ReadOnlyThreadTimeline } from "./ReadOnlyThreadTimeline";

function LinkedPendingApprovalCard(props: {
  readonly approval: ThreadPendingApproval;
  readonly busy: boolean;
  readonly onRespond: (decision: ProviderApprovalDecision) => void;
}) {
  const { approval, busy, onRespond } = props;
  const gt = useGT();
  const options =
    approval.options && approval.options.length > 0
      ? approval.options
      : [
          { decision: "accept" as const, label: gt("Approve") },
          { decision: "decline" as const, label: gt("Decline") },
        ];
  return (
    <Alert variant="warning">
      <AlertTitle>{gt("Approval required")}</AlertTitle>
      <AlertDescription>
        <div className="flex flex-col gap-2">
          {approval.detail ? <p className="break-words">{approval.detail}</p> : null}
          {approval.reason ? (
            <p className="text-xs text-muted-foreground">{approval.reason}</p>
          ) : null}
          <div className="flex flex-wrap gap-1.5">
            {options.map((option) => (
              <Button
                key={option.decision}
                size="xs"
                variant={
                  option.decision === "decline" || option.decision === "cancel"
                    ? "outline"
                    : "default"
                }
                disabled={busy}
                onClick={() => onRespond(option.decision)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function LinkedPendingQuestionCard(props: {
  readonly pending: ThreadPendingUserInput;
  readonly busy: boolean;
  readonly onSubmit: (answers: ProviderUserInputAnswers) => void;
}) {
  const { pending, busy, onSubmit } = props;
  const gt = useGT();
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    Object.fromEntries(
      pending.questions.flatMap((question) =>
        question.initialAnswer === undefined
          ? []
          : [[question.id, { customAnswer: question.initialAnswer }]],
      ),
    ),
  );
  const builtAnswers = buildPendingUserInputAnswers(pending.questions, drafts);
  return (
    <Alert variant="info">
      <AlertTitle>{gt("Input needed")}</AlertTitle>
      <AlertDescription>
        <div className="flex flex-col gap-2.5">
          {pending.questions.map((question) => {
            const draft = drafts[question.id];
            return (
              <div key={question.id} className="flex flex-col gap-1.5">
                <p className="font-medium text-foreground">{question.question}</p>
                {question.options && question.options.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {question.options.map((option) => {
                      const optionValue = option.value ?? option.label;
                      const selected = isPendingUserInputOptionSelected(
                        question,
                        draft,
                        optionValue,
                      );
                      return (
                        <Button
                          key={optionValue}
                          size="xs"
                          variant={selected ? "default" : "outline"}
                          disabled={busy}
                          onClick={() =>
                            setDrafts((prev) => ({
                              ...prev,
                              [question.id]: togglePendingUserInputOptionSelection(
                                question,
                                prev[question.id],
                                optionValue,
                              ),
                            }))
                          }
                        >
                          {option.label}
                        </Button>
                      );
                    })}
                  </div>
                ) : null}
                {question.allowCustomAnswer !== false ? (
                  <Textarea
                    rows={1}
                    size="sm"
                    disabled={busy}
                    placeholder={gt("Type an answer…")}
                    value={draft?.customAnswer ?? ""}
                    onChange={(event) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [question.id]: setPendingUserInputCustomAnswer(
                          question,
                          prev[question.id],
                          event.target.value,
                        ),
                      }))
                    }
                  />
                ) : null}
              </div>
            );
          })}
          <div className="flex justify-end">
            <Button
              size="xs"
              disabled={busy || builtAnswers === null}
              onClick={() => {
                if (builtAnswers !== null) onSubmit(builtAnswers);
              }}
            >
              {gt("Send answers")}
            </Button>
          </div>
        </div>
      </AlertDescription>
    </Alert>
  );
}

/**
 * Composer area for a linked thread. When the hub and link allow control, sends follow-up
 * messages, stops active runs, and answers pending approvals/questions over the peer link;
 * otherwise falls back cleanly to the read-only bar.
 */
function LinkedThreadComposer(props: {
  /** The linked environment the thread is on. */
  readonly label: string;
  /** The environment that reads it. */
  readonly via: string;
  readonly working: boolean;
  readonly interactive: boolean;
  readonly canInterrupt: boolean;
  readonly canApprove: boolean;
  readonly canAnswerQuestions: boolean;
  readonly questionRestriction: LinkedThreadControlFailure | null;
  readonly restriction: LinkedThreadControlFailure | null;
  readonly onRetryControlState?: () => void;
  readonly sending: boolean;
  readonly interrupting: boolean;
  readonly respondingRequestId: RuntimeRequestId | null;
  readonly pendingApproval: ThreadPendingApproval | null;
  readonly pendingUserInput: ThreadPendingUserInput | null;
  readonly controlError: LinkedThreadControlFailure | null;
  readonly onDismissControlError: () => void;
  readonly onSend: (message: string) => Promise<boolean>;
  readonly onInterrupt: () => Promise<boolean>;
  readonly onRespondApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<boolean>;
  readonly onRespondUserInput: (
    requestId: RuntimeRequestId,
    answers: ProviderUserInputAnswers,
  ) => Promise<boolean>;
  readonly action?: ReactNode;
  readonly notice?: ComposerBannerStackItem | null;
}) {
  const { label, via } = props;
  const gt = useGT();
  const [draft, setDraft] = useState("");

  const submitDraft = async () => {
    const trimmed = draft.trim();
    if (!trimmed || props.sending) return;
    const sent = await props.onSend(trimmed);
    if (sent) setDraft("");
  };

  const banners: ComposerBannerStackItem[] = [];
  if (props.notice) banners.push(props.notice);
  if (props.controlError) {
    banners.push({
      id: "control-error",
      variant: props.controlError.blocksControl ? "warning" : "error",
      icon: <PlugIcon />,
      title: props.controlError.title,
      description: props.controlError.detail,
      actions: props.controlError.blocksControl ? undefined : (
        <Button size="xs" variant="ghost" onClick={props.onDismissControlError}>
          <T>Dismiss</T>
        </Button>
      ),
    });
  }
  if (
    !props.interactive &&
    props.restriction &&
    (!props.controlError || props.restriction.retryable)
  ) {
    banners.push({
      id: "control-restriction",
      variant: props.restriction.retryable ? "warning" : "info",
      icon: <PlugIcon />,
      title: props.restriction.title,
      description: props.restriction.detail,
      actions:
        props.restriction.retryable && props.onRetryControlState ? (
          <Button size="xs" variant="ghost" onClick={props.onRetryControlState}>
            <T>Try again</T>
          </Button>
        ) : undefined,
    });
  }

  return (
    <div className="chat-composer-lane flex shrink-0 flex-col gap-1.5 pt-1.5 pb-4 sm:pt-2 sm:pb-5">
      {banners.length > 0 ? <ComposerBannerStack items={banners} detached /> : null}
      {props.interactive && props.pendingApproval ? (
        <div className="chat-content-lane">
          {props.canApprove ? (
            <LinkedPendingApprovalCard
              key={props.pendingApproval.requestId}
              approval={props.pendingApproval}
              busy={props.respondingRequestId === props.pendingApproval.requestId}
              onRespond={(decision) =>
                void props.onRespondApproval(props.pendingApproval!.requestId, decision)
              }
            />
          ) : (
            <Alert variant="warning">
              <AlertTitle>
                <T>Approval requires a full-access link</T>
              </AlertTitle>
              <AlertDescription>
                <T>
                  Links below full access cannot approve tool actions. Connect directly or re-link
                  with full access.
                </T>
              </AlertDescription>
            </Alert>
          )}
        </div>
      ) : null}
      {props.interactive && !props.pendingApproval && props.pendingUserInput ? (
        <div className="chat-content-lane">
          {props.canAnswerQuestions ? (
            <LinkedPendingQuestionCard
              key={props.pendingUserInput.requestId}
              pending={props.pendingUserInput}
              busy={props.respondingRequestId === props.pendingUserInput.requestId}
              onSubmit={(answers) =>
                void props.onRespondUserInput(props.pendingUserInput!.requestId, answers)
              }
            />
          ) : props.questionRestriction ? (
            <Alert variant="warning">
              <AlertTitle>{props.questionRestriction.title}</AlertTitle>
              <AlertDescription>{props.questionRestriction.detail}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <div className="relative z-10">
            {props.interactive ? (
              <div className="flex flex-col gap-2 px-3 py-2.5">
                <Textarea
                  unstyled
                  rows={1}
                  disabled={props.sending}
                  placeholder={gt("Message {label} via {via}…", { label, via })}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void submitDraft();
                    }
                  }}
                />
                <div className="flex items-center justify-between gap-2">
                  <span role="status" className="min-w-0 truncate text-xs text-muted-foreground">
                    {props.working
                      ? gt("On {label} via {via} · Working", { label, via })
                      : gt("On {label} via {via}", { label, via })}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {props.action}
                    {props.working ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={props.interrupting}
                        onClick={() => void props.onInterrupt()}
                      >
                        <SquareIcon aria-hidden />
                        <T>Stop</T>
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      disabled={props.sending || !draft.trim()}
                      onClick={() => void submitDraft()}
                    >
                      {props.sending ? <Spinner size="sm" /> : <ArrowUpIcon aria-hidden />}
                      <T>Send</T>
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <ReadOnlyComposerBar
                actions={
                  <div className="flex shrink-0 items-center gap-1.5">
                    {props.action}
                    {props.working && props.canInterrupt ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={props.interrupting}
                        onClick={() => void props.onInterrupt()}
                      >
                        <SquareIcon aria-hidden />
                        <T>Stop</T>
                      </Button>
                    ) : null}
                  </div>
                }
              >
                <ReadOnlyComposerLead>
                  <EyeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium text-foreground">
                    <T>Read-only</T>
                  </span>
                </ReadOnlyComposerLead>
                <ReadOnlyComposerStatus role="status">
                  {props.working
                    ? gt("On {label} via {via} · Working", { label, via })
                    : gt("On {label} via {via}", { label, via })}
                </ReadOnlyComposerStatus>
              </ReadOnlyComposerBar>
            )}
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}

const NO_ATTACHMENT_URLS: ReadonlyMap<string, string> = new Map();
const noAttachmentUrls = () => NO_ATTACHMENT_URLS;
const ignore = () => {};

/**
 * A linked environment's thread, streamed through the environment this client is connected to
 * and drawn by the timeline every thread uses. When the hub and link allow control, users can
 * send messages, stop runs, and answer pending approvals or questions without direct pairing.
 */
export function LinkedThread(props: {
  /** The thread whose panel shows it as a tab, or null on the main screen. */
  readonly panelRef: ScopedThreadRef | null;
  readonly surface: LinkedThreadSurface;
  /** Whether it is showing; the stream runs only while it is. */
  readonly visible: boolean;
  /** What sits above the timeline on the main screen; a tab already names the thread. */
  readonly renderHeader?: (title: string) => ReactNode;
}) {
  const { surface, panelRef } = props;
  const gt = useGT();
  const m = useMessages();
  const via = useEnvironment(surface.viaEnvironmentId)?.label ?? gt("this environment");
  const { view, error, retry } = useLinkedThreadView(panelRef, surface, props.visible);
  const [turnItemSource] = useState(() => linkedThreadItemSource(surface));
  const label = surface.label;
  const projection = view?.thread.projection ?? null;
  const working = projection !== null && isLinkedThreadWorking(projection);
  const controlRevision = projection === null ? undefined : linkedThreadControlRevision(projection);
  const control = useLinkedThreadControl(
    surface,
    props.visible && projection !== null,
    controlRevision,
  );
  const connection = useConnectLinkedEnvironment(panelRef, surface);
  const connectState = connection.state;
  const connecting = connectState.phase === "connecting";
  const connect = async () => {
    const outcome = await connection.connect();
    if (outcome.type === "connected") {
      toastManager.add({
        type: "success",
        title: gt("Connected to {label}", { label }),
        description: gt("This device is paired with it and can use its threads."),
      });
    }
  };
  const interactive =
    projection !== null && control.canControl && !control.controlError?.blocksControl;
  const pendingRequests = projection === null ? null : derivePendingThreadRequests(projection);
  const pendingApproval =
    pendingRequests?.approvals.find((approval) => approval.responseCapability === "live") ?? null;
  const pendingUserInput =
    pendingRequests?.userInputs.find((pending) => pending.responseCapability !== "not_resumable") ??
    null;

  const connectNotice: ComposerBannerStackItem | null =
    connectState.phase === "connecting"
      ? {
          id: "connecting",
          variant: "info",
          icon: <Spinner size="sm" />,
          title: gt("Connecting to {label}…", { label }),
        }
      : connectState.phase === "unreachable"
        ? {
            id: "unreachable",
            variant: "warning",
            icon: <PlugIcon />,
            title: gt("{label} is not reachable from this device", { label: connectState.label }),
            description: gt(
              "Join a network it is on, such as its Tailscale network, and try again. You can keep reading here.",
            ),
          }
        : connectState.phase === "manual"
          ? {
              id: "manual",
              variant: "info",
              icon: <PlugIcon />,
              title: gt("{label} needs a pairing code", { label: connectState.prefill.label }),
              description: gt("Create one on it, then add it to this device as an environment."),
              actions: (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => connection.addWithCode(connectState.prefill)}
                >
                  <T>Enter code</T>
                </Button>
              ),
            }
          : null;
  const connectAction = (
    <Button size="sm" variant="outline" disabled={connecting} onClick={() => void connect()}>
      <PlugIcon aria-hidden />
      <span className="@max-[320px]/composer-surface:sr-only">
        {interactive ? <T>Connect directly</T> : <T>Connect to interact</T>}
      </span>
    </Button>
  );
  const failure = error === null ? null : linkedThreadFailure(error, { via, label }, m);
  const retryAction = failure?.retryable ? (
    <AlertAction>
      <Button size="sm" variant="outline" onClick={retry}>
        <T>Try again</T>
      </Button>
    </AlertAction>
  ) : null;
  // A file or visual lives on the linked environment, which this client has no way to ask.
  const renderHtmlRender = useStableCallback(() => (
    <p className="chat-content-lane text-xs text-muted-foreground">
      {gt("Open this thread on {label} to see this visual.", { label })}
    </p>
  ));
  const historyControls: MessagesTimelineHistoryControls | undefined =
    view === null || view.thread.historyCursor === null
      ? undefined
      : {
          hasMoreHistory: true,
          loading: view.history.loading,
          error: view.history.failed ? gt("Could not load earlier turns. Try again.") : null,
          onLoadEarlier: view.loadEarlier,
        };
  return (
    // `data-chat-canvas` gives the timeline the side gutters it has in a thread's own chat.
    <div
      data-chat-canvas
      className="flex h-full min-h-0 flex-col [--chat-lane-inset-end:0px] [--chat-lane-inset-start:0px] [--chat-timeline-gutter:0px]"
    >
      {props.renderHeader?.(
        linkedThreadTitle(
          { title: projection?.thread.title || surface.title },
          gt("Thread on {label}", { label }),
        ),
      )}
      {projection === null ? (
        <>
          <div className="chat-composer-lane min-h-0 flex-1 overflow-y-auto py-3">
            <div className="chat-content-lane">
              {failure === null ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner size="sm" />
                  <T>
                    Reading from <Var>{label}</Var>…
                  </T>
                </div>
              ) : (
                <Alert variant="error">
                  <AlertTitle>{failure.title}</AlertTitle>
                  <AlertDescription>{failure.detail}</AlertDescription>
                  {retryAction}
                </Alert>
              )}
            </div>
          </div>
          <LinkedThreadComposer
            label={label}
            via={via}
            working={false}
            interactive={false}
            canInterrupt={false}
            canApprove={false}
            canAnswerQuestions={false}
            questionRestriction={null}
            restriction={null}
            sending={false}
            interrupting={false}
            respondingRequestId={null}
            pendingApproval={null}
            pendingUserInput={null}
            controlError={null}
            onDismissControlError={ignore}
            onSend={async () => false}
            onInterrupt={async () => false}
            onRespondApproval={async () => false}
            onRespondUserInput={async () => false}
            notice={connectNotice}
            action={connectAction}
          />
        </>
      ) : (
        <ReadOnlyThreadTimeline
          // No ":" so the timeline finds no environment thread behind the key.
          threadKey={`linked-${encodeURIComponent(surface.id)}`}
          projection={projection}
          historyControls={historyControls}
          turnItemSource={turnItemSource}
          attachmentUrls={noAttachmentUrls}
          onImageExpand={ignore}
          onFileOpen={ignore}
          renderHtmlRender={renderHtmlRender}
        >
          {() => (
            <>
              {failure === null ? null : (
                <div className="chat-composer-lane shrink-0 pb-2">
                  <div className="chat-content-lane">
                    <Alert variant="warning">
                      <AlertTitle>{failure.title}</AlertTitle>
                      <AlertDescription>
                        {failure.detail} <T>Showing what was read before.</T>
                      </AlertDescription>
                      {retryAction}
                    </Alert>
                  </div>
                </div>
              )}
              <LinkedThreadComposer
                label={label}
                via={via}
                working={working}
                interactive={interactive}
                canInterrupt={control.canInterrupt}
                canApprove={control.canApprove}
                canAnswerQuestions={control.canAnswerQuestions}
                questionRestriction={control.questionRestriction}
                restriction={control.restriction}
                onRetryControlState={control.retryControlState}
                sending={control.sending}
                interrupting={control.interrupting}
                respondingRequestId={control.respondingRequestId}
                pendingApproval={pendingApproval}
                pendingUserInput={pendingUserInput}
                controlError={control.controlError}
                onDismissControlError={control.dismissError}
                onSend={control.send}
                onInterrupt={control.interrupt}
                onRespondApproval={(requestId, decision) =>
                  control.respond({ requestId, decision })
                }
                onRespondUserInput={(requestId, answers) => control.respond({ requestId, answers })}
                notice={connectNotice}
                action={connectAction}
              />
            </>
          )}
        </ReadOnlyThreadTimeline>
      )}
    </div>
  );
}

/** A linked environment's thread as a right panel tab. Key it by its surface id. */
export function LinkedThreadPane(props: {
  /** The thread whose panel shows the tab. */
  readonly panelRef: ScopedThreadRef;
  readonly surface: LinkedThreadSurface;
  /** Whether the tab is showing. */
  readonly visible: boolean;
}) {
  return <LinkedThread panelRef={props.panelRef} surface={props.surface} visible={props.visible} />;
}
