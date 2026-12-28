import { useAtomValue } from "@effect/atom-react";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";
import { msg, useMessages } from "gt-react-native";

import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentId, ReviewDiffPreviewSource, ThreadId } from "@t3tools/contracts";

import { useCheckpointDiff } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentPresentation } from "../../state/presentation";
import { lastReviewGitSectionsAtom, reviewEnvironment } from "../../state/review";
import { lastReviewTurnDiffsAtom, reviewTurnDiffText } from "../../state/reviewTurnDiffs";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadProjection } from "../../state/use-thread-detail";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../state/use-thread-selection";
import { vcsEnvironment } from "../../state/vcs";
import { resolveMobileRemoteSubRepos } from "./remoteSubRepos";
import {
  buildReviewSectionItems,
  getReadyReviewCheckpoints,
  getReviewSectionIdForCheckpoint,
  resolveReviewSelectedSectionId,
  reviewTurnDiffsBySectionId,
  type ReviewGitSectionKind,
  type ReviewSectionItem,
} from "./reviewModel";
import {
  setReviewSelectedSectionId,
  setReviewSelectedSubRepoPath,
  type ReviewCacheForThread,
} from "./reviewState";

const NO_GIT_SECTIONS_ATOM = Atom.make<ReadonlyArray<ReviewDiffPreviewSource>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:git-sections:null"),
);
const NO_TURN_DIFFS_ATOM = Atom.make<Readonly<Record<number, string>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:turn-diffs:null"),
);

export function useReviewSections(input: {
  readonly enabled?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly reviewCache: ReviewCacheForThread;
}) {
  const { environmentId, reviewCache, threadId } = input;
  const messages = useMessages();
  const enabled = input.enabled ?? true;
  const fileAccessSession = useEnvironmentQuery(
    environmentId === undefined ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const fileEnvironment = useEnvironmentPresentation(environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const selectedThread = useSelectedThreadProjection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const { selectedThreadProject } = useThreadSelection();
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const rootVcsStatusQuery = useEnvironmentQuery(
    enabled && environmentId !== undefined && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const remoteSubRepoState = resolveMobileRemoteSubRepos({
    threadCwd: selectedThreadCwd,
    vcsStatus: rootVcsStatusQuery.data,
    selectedSubRepoPath: reviewCache.selectedSubRepoPath,
  });
  const activeDiffCwd = remoteSubRepoState.activeDiffCwd;
  const suppressBranchRange =
    remoteSubRepoState.isMultiRepo && !remoteSubRepoState.historySupported;
  const diffPreviewQuery = (sourceKind: ReviewGitSectionKind) =>
    canReadFiles &&
    enabled &&
    environmentId !== undefined &&
    activeDiffCwd !== null &&
    !(suppressBranchRange && sourceKind === "branch-range")
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: { cwd: activeDiffCwd, sourceKind },
        })
      : null;
  const workingTreePreview = useEnvironmentQuery(diffPreviewQuery("working-tree"));
  const branchPreview = useEnvironmentQuery(diffPreviewQuery("branch-range"));
  const lastGitSections = useAtomValue(
    environmentId !== undefined && activeDiffCwd !== null
      ? lastReviewGitSectionsAtom(environmentId, activeDiffCwd)
      : NO_GIT_SECTIONS_ATOM,
  );

  const gitSections = (
    suppressBranchRange
      ? ([["working-tree", workingTreePreview]] as const)
      : ([
          ["working-tree", workingTreePreview],
          ["branch-range", branchPreview],
        ] as const)
  ).flatMap(([kind, preview]) =>
    (preview.data?.incomplete
      ? lastGitSections
      : (preview.data?.sources ?? lastGitSections)
    ).filter((source) => source.kind === kind),
  );

  const lastTurnDiffs = useAtomValue(
    environmentId !== undefined && threadId !== undefined
      ? lastReviewTurnDiffsAtom(environmentId, threadId)
      : NO_TURN_DIFFS_ATOM,
  );

  const readyCheckpoints = getReadyReviewCheckpoints(
    selectedThread === null ? [] : deriveThreadCheckpointSummaries(selectedThread.projection),
  );
  const checkpointBySectionId = new Map(
    readyCheckpoints.map((checkpoint) => [getReviewSectionIdForCheckpoint(checkpoint), checkpoint]),
  );
  // Turns show their last answered diff; the active turn's live query below overrides it.
  // Section ids and the selection do not depend on the live query, so they are resolved first.
  const cachedSections = buildReviewSectionItems({
    checkpoints: readyCheckpoints,
    gitSections: canReadFiles || fileAccess.isPending ? gitSections : [],
    turnDiffById: reviewTurnDiffsBySectionId(readyCheckpoints, lastTurnDiffs),
    gitSectionStates: {
      "working-tree": gitSectionState(fileAccess.isPending, workingTreePreview),
      "branch-range": suppressBranchRange
        ? null
        : gitSectionState(fileAccess.isPending, branchPreview),
    },
    ...(selectedThreadProject ? { rootName: selectedThreadProject.title } : {}),
    resolve: messages,
  });
  const selectedSectionId = resolveReviewSelectedSectionId(
    cachedSections,
    reviewCache.selectedSectionId,
  );

  const selectedCheckpoint =
    selectedSectionId === null ? undefined : checkpointBySectionId.get(selectedSectionId);
  const activeCheckpoint = selectedCheckpoint ?? readyCheckpoints[0] ?? null;
  const activeSectionId = activeCheckpoint
    ? getReviewSectionIdForCheckpoint(activeCheckpoint)
    : null;
  const activeTurnDiff = useCheckpointDiff({
    environmentId: enabled ? (environmentId ?? null) : null,
    threadId: enabled ? (threadId ?? null) : null,
    fromTurnCount:
      enabled && activeCheckpoint ? Math.max(0, activeCheckpoint.checkpointTurnCount - 1) : null,
    toTurnCount: enabled ? (activeCheckpoint?.checkpointTurnCount ?? null) : null,
    ignoreWhitespace: false,
  });
  const activeTurnDiffData = activeTurnDiff.data;
  const activeTurnDiffText = useMemo(
    () => (activeTurnDiffData == null ? null : reviewTurnDiffText(activeTurnDiffData)),
    [activeTurnDiffData],
  );

  const reviewSections = cachedSections.map((section): ReviewSectionItem => {
    if (section.kind === "turn") {
      return section.id === activeSectionId
        ? {
            ...section,
            diff: activeTurnDiffText ?? section.diff,
            isLoading: activeTurnDiff.isPending,
          }
        : section;
    }
    // Keep the selected section while its grant loads, without displaying cached host files.
    return fileAccess.isPending ? { ...section, diff: null, isLoading: true } : section;
  });
  const selectedSection =
    reviewSections.find((section) => section.id === selectedSectionId) ?? null;

  const selectedGitPreview =
    selectedSection?.kind === "working-tree"
      ? workingTreePreview
      : selectedSection?.kind === "branch-range"
        ? branchPreview
        : null;

  const refreshRemoteSubRepos = async () => {
    if (!enabled || environmentId === undefined || selectedThreadCwd === null) {
      return;
    }
    const statusResult = await refreshVcsStatus({
      environmentId,
      input: { cwd: selectedThreadCwd },
    });
    if (rootVcsStatusQuery.error !== null) {
      rootVcsStatusQuery.refresh();
    }
    const nextState =
      statusResult._tag === "Success"
        ? resolveMobileRemoteSubRepos({
            threadCwd: selectedThreadCwd,
            vcsStatus: statusResult.value,
            selectedSubRepoPath: reviewCache.selectedSubRepoPath,
          })
        : remoteSubRepoState;
    const nextSuppressBranchRange = nextState.isMultiRepo && !nextState.historySupported;
    if (nextSuppressBranchRange && selectedSection?.kind === "branch-range") {
      if (reviewCache.threadKey) {
        setReviewSelectedSectionId(reviewCache.threadKey, "git:working-tree");
      }
      if (nextState.activeDiffCwd === activeDiffCwd) {
        workingTreePreview.refresh();
      }
      return;
    }
    if (nextState.activeDiffCwd !== activeDiffCwd) {
      return;
    }
    if (selectedGitPreview) {
      selectedGitPreview.refresh();
    } else if (selectedSection?.kind !== "turn") {
      workingTreePreview.refresh();
    }
  };

  const refreshSelectedSection = async () => {
    if (!enabled) {
      return;
    }
    if (selectedSection?.kind === "turn") {
      activeTurnDiff.refresh();
      return;
    }
    if (
      environmentId !== undefined &&
      selectedThreadCwd !== null &&
      remoteSubRepoState.isMultiRepo
    ) {
      await refreshRemoteSubRepos();
      return;
    }
    if (selectedGitPreview) {
      selectedGitPreview.refresh();
    } else {
      workingTreePreview.refresh();
      if (!suppressBranchRange) {
        branchPreview.refresh();
      }
    }
  };

  const selectSection = (sectionId: string) => {
    if (reviewCache.threadKey) {
      setReviewSelectedSectionId(reviewCache.threadKey, sectionId);
    }
  };

  const selectRemoteSubRepo = (subRepoPath: string) => {
    if (!reviewCache.threadKey) return;
    setReviewSelectedSubRepoPath(reviewCache.threadKey, subRepoPath);
    if (!canReadFiles) return;
    const keepBranchRange =
      remoteSubRepoState.historySupported && selectedSection?.kind === "branch-range";
    setReviewSelectedSectionId(
      reviewCache.threadKey,
      keepBranchRange ? "git:branch-range" : "git:working-tree",
    );
  };

  return {
    error:
      (selectedSection?.kind === "turn"
        ? activeTurnDiff.error
        : (selectedGitPreview?.error ?? null)) ??
      (selectedSection === null && !fileAccess.isPending && !canReadFiles
        ? (fileAccess.error ?? messages(msg("This connection cannot read local diffs.")))
        : null),
    isSelectedSectionPending:
      selectedSection?.kind === "turn"
        ? activeTurnDiff.isPending
        : (selectedGitPreview?.isPending ?? false),
    activeDiffCwd,
    remoteSubRepos: remoteSubRepoState.subRepos,
    selectedRemoteSubRepo: remoteSubRepoState.selectedSubRepo,
    remoteSubReposTruncated: remoteSubRepoState.truncated,
    selectRemoteSubRepo,
    refreshRemoteSubRepos,
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
  };
}

function gitSectionState(
  isFileAccessPending: boolean,
  preview: { readonly isPending: boolean; readonly error: string | null },
) {
  if (isFileAccessPending || preview.isPending) return "loading";
  return preview.error === null ? null : "failed";
}
