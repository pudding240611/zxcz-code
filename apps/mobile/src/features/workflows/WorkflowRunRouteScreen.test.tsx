import { EnvironmentId, type WorkflowRun, type WorkflowRunsSnapshot } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  liveQuery: { kind: "live" },
  snapshot: null as WorkflowRunsSnapshot | null,
  liveError: null as string | null,
  historicalRun: null as WorkflowRun | null,
  historicalError: null as string | null,
  historicalPending: false,
  requestedRunIds: [] as string[],
}));

vi.mock("react-native", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios" },
    Pressable: Container,
    ScrollView: Container,
    Text: Container,
    View: Container,
  };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: vi.fn() },
  useNavigation: () => ({ canGoBack: () => false, goBack: vi.fn(), dispatch: vi.fn() }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("../../components/RelativeTime", () => ({
  RelativeTime: (props: { readonly timestamp: string }) => <time>{props.timestamp}</time>,
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({ title }: { readonly title: string }) => <h1>{title}</h1>,
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title }: { readonly title: string }) => <h2>{title}</h2>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label }: { readonly label: string }) => <button type="button">{label}</button>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => undefined }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ title, detail }: { readonly title: string; readonly detail: string }) => (
    <div>
      <span>{title}</span>
      <span>{detail}</span>
    </div>
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentSessionId: () => null,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => false,
}));
vi.mock("./WorkflowStepCard", () => ({
  BeatCard: ({ beat }: { readonly beat: { readonly name: string } }) => <div>beat:{beat.name}</div>,
  Card: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Facts: () => null,
  plain: (text: string) => text,
  reportFailure: () => undefined,
  useWorkflowThreadOpener: () => () => vi.fn(),
  workflowRunFeedOf: (
    node: { readonly run: { readonly runId: string } },
    steps: ReadonlyArray<{ readonly name: string; readonly kind: string; readonly status: string }>,
  ) =>
    steps.map((step) => ({
      ...step,
      runId: node.run.runId,
      thread: null,
      children: [],
    })),
}));
vi.mock("./WorkflowsScreen", () => ({
  WORKFLOW_TONE_CLASS: { running: "", completed: "", paused: "", failed: "" },
  WorkflowChip: () => null,
}));
vi.mock("./WorkflowSubject", () => ({
  useWorkflowSubjectOpener: () => () => vi.fn(),
  workflowSubjectLine: () => "",
}));
vi.mock("./WorkflowTimeline", () => ({
  WorkflowTimeline: () => null,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    workflowsLive: () => state.liveQuery,
    workflowRun: ({ input }: { readonly input: { readonly runId: string } }) => ({
      kind: "run",
      runId: input.runId,
    }),
    cancelWorkflowRun: { permissionAtom: () => ({}) },
    resumeWorkflowRun: {},
    answerWorkflowQuestion: {},
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (request: { readonly kind?: string; readonly runId?: string } | null) => {
    if (request === null) {
      return {
        data: null,
        successResult: null,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: false,
        refresh: vi.fn(),
      };
    }
    if (request === state.liveQuery) {
      return {
        data: state.snapshot,
        successResult: null,
        error: state.liveError,
        failure: null,
        isPending: false,
        isSuccess: state.snapshot !== null,
        refresh: vi.fn(),
      };
    }
    const runId = request.runId ?? "";
    if (!state.requestedRunIds.includes(runId)) {
      state.requestedRunIds.push(runId);
    }
    if (state.historicalPending) {
      return {
        data: null,
        successResult: null,
        error: null,
        failure: null,
        isPending: true,
        isSuccess: false,
        refresh: vi.fn(),
      };
    }
    if (state.historicalError !== null) {
      return {
        data: null,
        successResult: null,
        error: state.historicalError,
        failure: state.historicalError.includes("was not found")
          ? { _tag: "WorkflowRequestError", message: state.historicalError }
          : null,
        isPending: false,
        isSuccess: false,
        refresh: vi.fn(),
      };
    }
    return {
      data:
        state.historicalRun === null
          ? null
          : {
              run: state.historicalRun,
              steps: [
                {
                  name: "verify",
                  kind: "step",
                  status: "completed",
                  attempts: 1,
                  detail: null,
                  threadId: null,
                  environmentId: null,
                  result: null,
                  said: null,
                  startedAt: "2026-11-01T00:00:00.000Z",
                  endedAt: "2026-11-01T00:05:00.000Z",
                },
              ],
              references: [],
              children: [],
            },
      successResult: null,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: state.historicalRun !== null,
      refresh: vi.fn(),
    };
  },
}));

import { WorkflowRunRouteScreen } from "./WorkflowRunRouteScreen";
import { WorkflowStepSheet } from "./WorkflowStepSheet";

const envId = EnvironmentId.make("env-1");
const makeRun = (runId: string, title: string): WorkflowRun => ({
  runId,
  workflow: "release",
  version: 1,
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:05:00.000Z",
  endedAt: "2026-11-01T00:05:00.000Z",
  title,
});

describe("WorkflowRunRouteScreen", () => {
  it("falls back to workflowRun when an older run is absent from workflowsLive", () => {
    const renderRoute = (runId: string) =>
      renderToStaticMarkup(
        <WorkflowRunRouteScreen route={{ params: { environmentId: envId, runId } }} />,
      );

    state.snapshot = { workflows: [], runs: [], questions: [] };
    state.liveError = null;
    state.historicalPending = true;
    state.historicalError = null;
    state.historicalRun = null;
    state.requestedRunIds = [];
    expect(renderRoute("old-run")).toContain("Loading the run…");
    expect(state.requestedRunIds).toEqual(["old-run"]);

    state.historicalPending = false;
    state.historicalError = "Network reset";
    const errHtml = renderRoute("old-run");
    expect(errHtml).toContain("Could not load the run");
    expect(errHtml).toContain("Network reset");

    state.historicalError = "Workflow run missing-run was not found.";
    expect(renderRoute("missing-run")).toContain("This run is not in the list");

    state.historicalError = null;
    state.historicalRun = makeRun("old-run", "Archived release");
    const okHtml = renderRoute("old-run");
    expect(okHtml).toContain("Archived release");
    expect(okHtml).toContain("release");

    const stepHtml = renderToStaticMarkup(
      <WorkflowStepSheet
        route={{ params: { environmentId: envId, runId: "old-run", step: "verify" } }}
      />,
    );
    expect(stepHtml).toContain("beat:verify");
    expect(stepHtml).not.toContain("Loading the step…");
  });
});
