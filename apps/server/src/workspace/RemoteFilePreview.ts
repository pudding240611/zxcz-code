import type { ProjectReadFileInput, ProjectReadFileResult } from "@t3tools/contracts";
import { scrubSecrets } from "@t3tools/shared/secretScrubber";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { hasSensitiveMemoryContent } from "../memory/MemoryContent.ts";
import { readRemoteDiffFileContentsIfRemote } from "./RemoteGitAdapter.ts";
import { isSafeRelativePath } from "./RemotePolicy.ts";

const MAX_PREVIEW_BYTES = 180 * 1024;
const SENSITIVE_COMPONENT =
  /^(?:\.(?:git|git-credentials|zxcz-remote|ssh|aws|kube|docker|gnupg|npmrc|netrc|pypirc|pgpass|htpasswd)|secrets?|credentials?|tokens?|passwords?|kubeconfig|project-registry|projects\.d)$|^(?:\.env|runner\.toml|agent\.toml|webcodex\.env|id_(?:rsa|ed25519|ecdsa|dsa))|\.(?:pem|key|p12|pfx|env|jks|keystore|kdbx|ppk|tfstate)(?:\.|$)/i;

export class RemoteFilePreviewError extends Schema.TaggedError<RemoteFilePreviewError>()(
  "RemoteFilePreviewError",
  {
    failure: Schema.Literals([
      "workspace_path_outside_root",
      "binary_file",
      "preview_too_large",
      "operation_failed",
    ]),
  },
) {}

export const readRemoteFilePreview = Effect.fn("WorkspaceFileSystem.readRemoteFilePreview")(
  function* (
    { cwd, relativePath: requestedPath }: ProjectReadFileInput,
    options?: Parameters<typeof readRemoteDiffFileContentsIfRemote>[1],
  ): Effect.fn.Return<ProjectReadFileResult, RemoteFilePreviewError> {
    const relativePath = requestedPath.replace(/^(?:\.\/)+/, "");
    if (
      !/\/\.zxcz-remote\/[^/]+$/.test(cwd) ||
      !isSafeRelativePath(relativePath) ||
      relativePath
        .split("/")
        .some(
          (segment) =>
            segment === "" ||
            segment === "." ||
            segment.includes(":") ||
            SENSITIVE_COMPONENT.test(segment),
        ) ||
      hasSensitiveMemoryContent(relativePath)
    ) {
      return yield* new RemoteFilePreviewError({ failure: "workspace_path_outside_root" });
    }
    // A working-tree addition requests one read_files item, without a Git blob or local read.
    const result = yield* readRemoteDiffFileContentsIfRemote(
      {
        cwd,
        sourceKind: "working-tree",
        changeType: "new",
        oldPath: relativePath,
        newPath: relativePath,
        baseRef: null,
        headRef: null,
      },
      options,
    ).pipe(
      Effect.mapError(
        (error) =>
          new RemoteFilePreviewError({
            failure:
              error.detail === "Remote file exceeds expansion preview byte limit."
                ? "preview_too_large"
                : "operation_failed",
          }),
      ),
    );
    if (!result) {
      return yield* new RemoteFilePreviewError({ failure: "operation_failed" });
    }
    if (Buffer.byteLength(result.newContents, "utf8") > MAX_PREVIEW_BYTES) {
      return yield* new RemoteFilePreviewError({ failure: "preview_too_large" });
    }
    if (/[^\P{Cc}\t\n\r]/u.test(result.newContents)) {
      return yield* new RemoteFilePreviewError({ failure: "binary_file" });
    }

    let contents = scrubSecrets(result.newContents);
    if (hasSensitiveMemoryContent(contents)) {
      contents = contents
        .split("\n")
        .map((line) => (hasSensitiveMemoryContent(line) ? "[redacted-secret]" : line))
        .join("\n");
      if (hasSensitiveMemoryContent(contents)) contents = "[redacted-secret]";
    }
    const byteLength = Buffer.byteLength(contents, "utf8");
    if (byteLength > MAX_PREVIEW_BYTES) {
      return yield* new RemoteFilePreviewError({ failure: "preview_too_large" });
    }
    return { relativePath, contents, byteLength, truncated: false, remotePreview: true };
  },
);
