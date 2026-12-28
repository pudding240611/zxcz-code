import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  EDITORS,
  EditorId,
  EnvironmentAuthorizationError,
  EnvironmentId,
  isLocalEditorFileUrl,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  mapAtomCommandResult,
  type AtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import {
  isAbsolutePath,
  resolveWorkspaceFilePath,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import { m } from "./i18n/messages";
import { useRightPanelStore } from "./rightPanelStore";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";
import { readEnvironmentScope } from "./state/session";

const LAST_EDITOR_KEY = "zxcz:last-editor";
const REMOTE_WORKSPACE_PLACEHOLDER_SEGMENT = ".zxcz-remote";

export type PreferredEditorOpenResult = EditorId | "in-app-preview";

export interface RemoteWorkspacePreviewTarget {
  readonly relativePath: string;
  readonly line?: number;
}

function hasRawUriTraversal(rawUri: string): boolean {
  const withoutScheme = rawUri.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u, "");
  const slashIndex = withoutScheme.indexOf("/");
  if (slashIndex === -1) return false;
  const rawPathname = withoutScheme.slice(slashIndex).split(/[?#]/, 1)[0] ?? "";
  for (const segment of rawPathname.split("/")) {
    const decoded = safeDecodeURIComponent(segment);
    if (decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return true;
    }
  }
  return false;
}

function parseLocalEditorUrl(
  rawUri: string,
): { readonly path: string; readonly hash: string } | null {
  try {
    const parsed = new URL(rawUri);
    if (!isLocalEditorFileUrl(parsed)) return null;
    return {
      path: stripSlashPrefixedWindowsDrive(parsed.pathname),
      hash: parsed.hash,
    };
  } catch {
    return null;
  }
}

function decodeTargetPathForRemoteCheck(targetPath: string): {
  readonly path: string;
  readonly line?: number;
  readonly traversal?: boolean;
} {
  const trimmed = targetPath.trim();
  const isFileUri = /^file:\/\//iu.test(trimmed);
  const uri = isFileUri ? parseFileUrlHref(trimmed) : parseLocalEditorUrl(trimmed);
  if (uri) {
    if (hasRawUriTraversal(trimmed)) {
      return { path: safeDecodeURIComponent(uri.path), traversal: true };
    }
    if (uri.hash) {
      const { line } = splitFilePathPosition("", uri.hash);
      const decoded = safeDecodeURIComponent(uri.path);
      return line === undefined ? { path: decoded } : { path: decoded, line };
    }
    // Split `:line` before percent-decoding so `%3A42` in a filename is not misread as line 42.
    const position = splitFilePathPosition(uri.path);
    const decoded = safeDecodeURIComponent(position.path);
    return position.line === undefined ? { path: decoded } : { path: decoded, line: position.line };
  }
  const position = splitFilePathPosition(trimmed);
  return position.line === undefined
    ? { path: position.path }
    : { path: position.path, line: position.line };
}

function rawUriHasSegment(rawUri: string, target: string): boolean {
  const withoutScheme = rawUri.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u, "");
  const slashIndex = withoutScheme.indexOf("/");
  if (slashIndex === -1) return false;
  const rawPathname = withoutScheme.slice(slashIndex).split(/[?#]/, 1)[0] ?? "";
  return rawPathname.split("/").some((segment) => safeDecodeURIComponent(segment) === target);
}

export function isRemoteWorkspacePlaceholderPath(targetPath: string | null | undefined): boolean {
  if (!targetPath) return false;
  const trimmed = targetPath.trim();
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed) &&
    rawUriHasSegment(trimmed, REMOTE_WORKSPACE_PLACEHOLDER_SEGMENT)
  ) {
    return true;
  }
  const { path } = decodeTargetPathForRemoteCheck(trimmed);
  return path.split(/[\\/]/).includes(REMOTE_WORKSPACE_PLACEHOLDER_SEGMENT);
}

export function hasUnsafeRemoteFileUri(href: string): boolean {
  const trimmed = href.trim();
  return (
    /^file:\/\//iu.test(trimmed) &&
    isRemoteWorkspacePlaceholderPath(trimmed) &&
    hasRawUriTraversal(trimmed)
  );
}

export function extractRemotePlaceholderRoot(targetPath: string | null | undefined): string | null {
  if (!targetPath) return null;
  const { path, traversal } = decodeTargetPathForRemoteCheck(targetPath);
  if (traversal) return null;
  const separator = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const segments = path.split(/[\\/]/);
  const markerIndex = segments.indexOf(REMOTE_WORKSPACE_PLACEHOLDER_SEGMENT);
  if (markerIndex === -1 || markerIndex + 1 >= segments.length) return null;
  const projectSegment = segments[markerIndex + 1];
  if (!projectSegment || projectSegment === "." || projectSegment === "..") return null;
  return segments.slice(0, markerIndex + 2).join(separator);
}

export function resolveRemoteWorkspacePreviewTarget(
  targetPath: string,
  workspaceRoot: string | null | undefined,
): RemoteWorkspacePreviewTarget | null {
  if (!workspaceRoot || !isRemoteWorkspacePlaceholderPath(workspaceRoot)) {
    return null;
  }
  const { path, line, traversal } = decodeTargetPathForRemoteCheck(targetPath);
  if (traversal || !path || /[\\/]$/.test(path)) {
    return null;
  }
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return null;
  }
  const candidatePath = isAbsolutePath(path) ? path : resolveWorkspaceFilePath(path, workspaceRoot);
  const rawRelative = workspaceRelativeFilePath(candidatePath, workspaceRoot);
  if (rawRelative === null || rawRelative === ".") {
    return null;
  }
  const rawSegments = rawRelative.split(/[\\/]/);
  if (rawSegments.includes("..")) {
    return null;
  }
  const segments = rawSegments.filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) {
    return null;
  }
  const relativePath = segments.join("/");
  return line === undefined ? { relativePath } : { relativePath, line };
}

export class PreferredEditorEnvironmentRequiredError extends Schema.TaggedError<PreferredEditorEnvironmentRequiredError>()(
  "PreferredEditorEnvironmentRequiredError",
  {
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return m(
      msg("Cannot open {targetPath} because no environment is selected.", {
        targetPath: this.targetPath,
      }),
    );
  }
}

export class PreferredEditorUnavailableError extends Schema.TaggedError<PreferredEditorUnavailableError>()(
  "PreferredEditorUnavailableError",
  {
    environmentId: EnvironmentId,
    targetPath: Schema.String,
    availableEditorIds: Schema.Array(EditorId),
  },
) {
  override get message(): string {
    return m(
      msg("No available editor can open {targetPath} in environment {environmentId}.", {
        targetPath: this.targetPath,
        environmentId: this.environmentId,
      }),
    );
  }
}

export class RemoteFilePreviewUnavailableError extends Schema.TaggedError<RemoteFilePreviewUnavailableError>()(
  "RemoteFilePreviewUnavailableError",
  {
    environmentId: EnvironmentId,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return m(
      msg("Cannot open {targetPath} in the read-only preview panel for this remote workspace.", {
        targetPath: this.targetPath,
      }),
    );
  }
}

export function usePreferredEditor(availableEditors: ReadonlyArray<EditorId>) {
  const [lastEditor, setLastEditor] = useLocalStorage(LAST_EDITOR_KEY, null, EditorId);

  const effectiveEditor =
    lastEditor && availableEditors.includes(lastEditor)
      ? lastEditor
      : (EDITORS.find((editor) => availableEditors.includes(editor.id))?.id ?? null);

  return [effectiveEditor, setLastEditor] as const;
}

function resolveAndPersistPreferredEditor(availableEditors: readonly EditorId[]): EditorId | null {
  const availableEditorIds = new Set(availableEditors);
  let stored: EditorId | null = null;
  try {
    stored = getLocalStorageItem(LAST_EDITOR_KEY, EditorId);
  } catch (error) {
    console.warn("Could not read the preferred editor.", error);
  }
  if (stored && availableEditorIds.has(stored)) return stored;
  const editor = EDITORS.find((editor) => availableEditorIds.has(editor.id))?.id ?? null;
  if (editor) {
    try {
      setLocalStorageItem(LAST_EDITOR_KEY, editor, EditorId);
    } catch (error) {
      console.warn("Could not save the preferred editor.", error);
    }
  }
  return editor ?? null;
}

export function useOpenInPreferredEditor(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  projectRoot?: string,
  threadRef?: ScopedThreadRef | null,
) {
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  type OpenInEditorError = AtomCommandFailure<Awaited<ReturnType<typeof openInEditor>>>;

  return async (
    targetPath: string,
  ): Promise<
    AtomCommandResult<
      PreferredEditorOpenResult,
      | OpenInEditorError
      | PreferredEditorEnvironmentRequiredError
      | PreferredEditorUnavailableError
      | RemoteFilePreviewUnavailableError
      | EnvironmentAuthorizationError
    >
  > => {
    if (environmentId === null) {
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorEnvironmentRequiredError({
            targetPath,
          }),
        ),
      );
    }
    // Remote workspace placeholders are empty 0555 directories on the control hub; always route
    // them to the in-app read-only preview panel and never fall through to host editors.
    if (
      isRemoteWorkspacePlaceholderPath(targetPath) ||
      isRemoteWorkspacePlaceholderPath(projectRoot)
    ) {
      if (!readEnvironmentScope(environmentId, AuthFilesystemReadScope)) {
        return AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              requiredScope: AuthFilesystemReadScope,
              message: m(msg("This connection cannot read files on this environment.")),
            }),
          ),
        );
      }
      const previewTarget = resolveRemoteWorkspacePreviewTarget(targetPath, projectRoot);
      if (!threadRef || threadRef.environmentId !== environmentId || previewTarget === null) {
        return AsyncResult.failure(
          Cause.fail(
            new RemoteFilePreviewUnavailableError({
              environmentId,
              targetPath,
            }),
          ),
        );
      }
      useRightPanelStore
        .getState()
        .openFile(threadRef, previewTarget.relativePath, previewTarget.line);
      return AsyncResult.success("in-app-preview" as const);
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            message: m(msg("This connection cannot open an editor on this environment.")),
          }),
        ),
      );
    }
    const editor = resolveAndPersistPreferredEditor(availableEditors);
    if (!editor) {
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorUnavailableError({
            environmentId,
            targetPath,
            availableEditorIds: availableEditors,
          }),
        ),
      );
    }
    const uri = /^file:\/\//iu.test(targetPath) ? parseFileUrlHref(targetPath) : null;
    const { line, column } = uri ? splitFilePathPosition("", uri.hash) : {};
    const result = await openInEditor({
      environmentId,
      input: {
        cwd: uri ? safeDecodeURIComponent(uri.path) : targetPath,
        ...(uri ? { position: { line, column } } : {}),
        editor,
        ...(projectRoot ? { projectRoot } : {}),
      },
    });
    return mapAtomCommandResult(result, () => editor);
  };
}
