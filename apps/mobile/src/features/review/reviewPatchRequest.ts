import type { ReviewDiffPreviewSource } from "@t3tools/contracts";

export function buildMobileReviewFilePatchRequest(
  cwd: string,
  lazySource: Pick<ReviewDiffPreviewSource, "kind" | "baseRef" | "mergeBase" | "diffHash">,
  file: NonNullable<ReviewDiffPreviewSource["files"]>[number],
) {
  return {
    cwd,
    ...(lazySource.baseRef ? { baseRef: lazySource.baseRef } : {}),
    ...(lazySource.mergeBase ? { mergeBase: lazySource.mergeBase } : {}),
    ...(lazySource.diffHash ? { completionToken: lazySource.diffHash } : {}),
    file: {
      path: file.path,
      previousPath: file.previousPath,
      ...(file.changeType ? { changeType: file.changeType } : {}),
      sourceKind: lazySource.kind,
    },
  };
}
