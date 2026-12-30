import type { GitStatusEntry } from "@pierre/trees";
import { FileTree, useFileTree } from "@pierre/trees/react";
import { T, useGT } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import {
  PIERRE_TREE_UNSAFE_CSS,
  pierreTreeStyle,
  titleClippedPierreTreeRow,
} from "~/pierre-tree-theme";

import {
  areAllDirectoriesExpanded,
  setAllDirectoriesExpanded,
  subscribeOncePerTask,
} from "../files/fileTreeExpansion";
import { Button } from "../ui/button";
import {
  buildDiffFileTreeUpdates,
  compareDiffFileTreeEntries,
  collectDirectoryPaths,
  diffFileTreeModel,
  type DiffFileTreeEntry,
} from "./diffFileTree.logic";
import { diffFileTreePositions } from "@t3tools/client-runtime/diff-file-order";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export type { DiffFileTreeEntry } from "./diffFileTree.logic";

const LARGE_TREE_INITIAL_SLICE = 200;
const LARGE_TREE_CHUNK_THRESHOLD = 250;
const TIME_SLICE_BUDGET_MS = 8;

interface DiffFileTreeProps {
  readonly entries: ReadonlyArray<DiffFileTreeEntry>;
  readonly onSelectFile: (path: string) => void;
  readonly selectedPath?: string | null;
  readonly revealRequestId?: number;
  readonly ariaLabel: string;
  readonly headerAccessory?: ReactNode;
  readonly footer?: ReactNode;
  readonly className?: string;
}

export function DiffFileTree({
  entries,
  onSelectFile,
  selectedPath = null,
  revealRequestId = 0,
  ariaLabel,
  headerAccessory,
  footer,
  className,
}: DiffFileTreeProps) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const paths = entries.map((entry) => entry.path);
  const presented = diffFileTreeModel(paths);
  const modelPaths = presented.paths;
  const modelPathSet = new Set(modelPaths);
  const icons = presented.icons;
  const directoryPaths = collectDirectoryPaths(modelPaths);
  const directoryPathSet = new Set(directoryPaths);
  const positions = diffFileTreePositions(modelPaths);
  const [ordering] = useState(() => {
    let currentPositions: ReadonlyMap<string, number> = new Map();
    return {
      sort: compareDiffFileTreeEntries(() => currentPositions),
      update: (nextPositions: ReadonlyMap<string, number>) => {
        currentPositions = nextPositions;
      },
    };
  });
  const gitStatus: ReadonlyArray<GitStatusEntry> = entries.map((entry) => ({
    path: presented.modelPath(entry.path),
    status: entry.status,
  }));
  const syncingSelectionRef = useRef(false);
  const handledRevealRef = useRef<{
    path: string;
    revealRequestId: number;
  } | null>(null);
  const mountedPresentationRef = useRef<ReturnType<typeof diffFileTreeModel> | null>(null);
  const loadedPathsRef = useRef<ReadonlyArray<string>>([]);
  const pendingRevealRef = useRef<{ path: string; revealRequestId: number } | null>(null);

  // The tree model keeps the first selection handler it was given.
  const handleSelectionChange = useStableCallback((selectedPaths: ReadonlyArray<string>) => {
    if (syncingSelectionRef.current) return;
    const modelPath = selectedPaths.at(-1);
    if (modelPath && modelPathSet.has(modelPath)) {
      onSelectFile(presented.selectionPath(modelPath));
    }
  });

  const { model } = useFileTree({
    density: "compact",
    flattenEmptyDirectories: true,
    initialExpansion: "open",
    icons,
    onSelectionChange: handleSelectionChange,
    paths: [],
    search: false,
    sort: ordering.sort,
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS,
  });
  const allDirectoriesExpanded = useSyncExternalStore(
    (listener) => subscribeOncePerTask(model, listener),
    () => areAllDirectoriesExpanded(model, directoryPaths),
  );

  const revealModelPath = useStableCallback(
    (
      targetPath: string,
      targetRevealRequestId: number,
      presentation: ReturnType<typeof diffFileTreeModel>,
    ) => {
      const modelPath = presentation.modelPath(targetPath);
      const item = model.getItem(modelPath);
      if (item === null || item.isDirectory()) {
        pendingRevealRef.current = { path: targetPath, revealRequestId: targetRevealRequestId };
        return false;
      }
      pendingRevealRef.current = null;
      const handled = handledRevealRef.current;
      if (handled?.path === targetPath && handled.revealRequestId === targetRevealRequestId) {
        return true;
      }
      handledRevealRef.current = { path: targetPath, revealRequestId: targetRevealRequestId };
      syncingSelectionRef.current = true;
      for (const path of model.getSelectedPaths()) {
        if (path !== modelPath) model.getItem(path)?.deselect();
      }
      let ancestor = "";
      for (const segment of modelPath.split("/").slice(0, -1)) {
        ancestor += `${segment}/`;
        const directory = model.getItem(ancestor);
        if (directory !== null && "expand" in directory) directory.expand();
      }
      item.select();
      model.scrollToPath(modelPath, { offset: "nearest" });
      queueMicrotask(() => {
        syncingSelectionRef.current = false;
      });
      return true;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the icon set into the imperative Pierre file tree model
  useEffect(() => {
    model.setIcons(icons);
  }, [icons, model]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies path updates, ordering and git status to the imperative Pierre file tree model
  useEffect(() => {
    ordering.update(positions);
    const mounted = mountedPresentationRef.current;
    const loaded = loadedPathsRef.current;
    const fullyLoaded = mounted?.paths === modelPaths && loaded.length === modelPaths.length;
    if (fullyLoaded) return;

    let rafId: number | undefined;
    const scheduleTimeSlicedRemaining = (startIndex: number) => {
      let cursor = startIndex;
      const pump = () => {
        rafId = undefined;
        const deadline = performance.now() + TIME_SLICE_BUDGET_MS;
        while (cursor < modelPaths.length) {
          const end = Math.min(cursor + 32, modelPaths.length);
          const ops: Array<{ type: "add"; path: string }> = [];
          for (let i = cursor; i < end; i += 1) {
            ops.push({ type: "add", path: modelPaths[i]! });
          }
          model.batch(ops);
          cursor = end;
          loadedPathsRef.current = modelPaths.slice(0, cursor);
          if (performance.now() >= deadline) break;
        }
        const pending = pendingRevealRef.current;
        if (pending !== null) {
          revealModelPath(pending.path, pending.revealRequestId, presented);
        }
        if (cursor < modelPaths.length) {
          rafId = requestAnimationFrame(pump);
        } else {
          model.setGitStatus(gitStatus);
        }
      };
      rafId = requestAnimationFrame(pump);
    };

    if (mounted === null || (mounted.paths === modelPaths && loaded.length < modelPaths.length)) {
      mountedPresentationRef.current = presented;
      if (loaded.length > 0 && mounted?.paths === modelPaths) {
        scheduleTimeSlicedRemaining(loaded.length);
      } else if (
        modelPaths.length > LARGE_TREE_CHUNK_THRESHOLD &&
        typeof requestAnimationFrame === "function"
      ) {
        const initial = modelPaths.slice(0, LARGE_TREE_INITIAL_SLICE);
        model.resetPaths(initial);
        loadedPathsRef.current = initial;
        model.setGitStatus(gitStatus.slice(0, LARGE_TREE_INITIAL_SLICE));
        scheduleTimeSlicedRemaining(LARGE_TREE_INITIAL_SLICE);
      } else {
        model.resetPaths(modelPaths);
        loadedPathsRef.current = modelPaths;
        model.setGitStatus(gitStatus);
      }
    } else if (
      loaded.length === mounted.paths.length &&
      mounted.paths.every((path, index) => modelPaths[index] === path)
    ) {
      mountedPresentationRef.current = presented;
      const updates = buildDiffFileTreeUpdates(loaded, modelPaths);
      if (updates.length > 0) model.batch(updates);
      loadedPathsRef.current = modelPaths;
      model.setGitStatus(gitStatus);
    } else {
      mountedPresentationRef.current = presented;
      // A reset can turn a file path into a directory. Carry selection and focus
      // through real paths so paging keeps the same file without revealing it again.
      const focusedPath = model.getFocusedPath();
      const nextFocusedPath =
        focusedPath === null ? null : presented.modelPath(mounted.selectionPath(focusedPath));
      const selectedPaths = model
        .getSelectedPaths()
        .map((path) => presented.modelPath(mounted.selectionPath(path)))
        .filter((path) => path.endsWith("/") || modelPathSet.has(path));
      const collapsedDirectories = directoryPaths.filter((path) => {
        const directory = model.getItem(path);
        return directory !== null && "isExpanded" in directory && !directory.isExpanded();
      });
      syncingSelectionRef.current = true;
      model.resetPaths(modelPaths);
      loadedPathsRef.current = modelPaths;
      for (const path of model.getSelectedPaths()) model.getItem(path)?.deselect();
      for (const path of selectedPaths) model.getItem(path)?.select();
      queueMicrotask(() => {
        syncingSelectionRef.current = false;
      });
      for (const path of collapsedDirectories) {
        const directory = model.getItem(path);
        if (directory !== null && "collapse" in directory) directory.collapse();
      }
      if (
        nextFocusedPath !== null &&
        (modelPathSet.has(nextFocusedPath) || directoryPathSet.has(nextFocusedPath))
      ) {
        model.focusPath(nextFocusedPath);
      }
      model.setGitStatus(gitStatus);
    }
    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
    };
  }, [
    directoryPaths,
    directoryPathSet,
    gitStatus,
    model,
    modelPathSet,
    modelPaths,
    ordering,
    positions,
    presented,
    revealModelPath,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands ancestors, selects and scrolls to the requested file in the Pierre tree model
  useEffect(() => {
    if (selectedPath === null) {
      handledRevealRef.current = null;
      pendingRevealRef.current = null;
      return;
    }
    if (!revealModelPath(selectedPath, revealRequestId, presented)) {
      handledRevealRef.current = null;
    }
  }, [presented, revealModelPath, revealRequestId, selectedPath]);

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col bg-background", className)}>
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 text-xs text-muted-foreground in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader
      >
        <span className="px-1 font-medium text-foreground">
          <T>Files</T>
        </span>
        <span className="ml-auto tabular-nums">{entries.length}</span>
        {headerAccessory}
        {directoryPaths.length > 0 ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={
                  allDirectoriesExpanded ? gt("Collapse all folders") : gt("Expand all folders")
                }
                onClick={() =>
                  setAllDirectoriesExpanded(model, directoryPaths, !allDirectoriesExpanded)
                }
              />
            }
            label={allDirectoriesExpanded ? gt("Collapse all folders") : gt("Expand all folders")}
          >
            {allDirectoriesExpanded ? (
              <ChevronsDownUpIcon className="size-3.5" />
            ) : (
              <ChevronsUpDownIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      <FileTree
        model={model}
        aria-label={ariaLabel}
        onClickCapture={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          // Pierre emits no change for its sole selected row; read before the click to avoid double reveals.
          const selected = model.getSelectedPaths();
          const path = selected.length === 1 ? selected[0] : undefined;
          if (!path || !modelPathSet.has(path)) return;
          const clickedSelectedRow = event.nativeEvent
            .composedPath()
            .some(
              (node) => node instanceof HTMLElement && node.getAttribute("data-item-path") === path,
            );
          if (clickedSelectedRow) onSelectFile(presented.selectionPath(path));
        }}
        className="min-h-0 flex-1 overflow-hidden"
        style={pierreTreeStyle(resolvedTheme)}
        onPointerOver={titleClippedPierreTreeRow}
      />
      {footer}
    </div>
  );
}
