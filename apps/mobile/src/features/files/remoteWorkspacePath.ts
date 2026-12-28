const REMOTE_WORKSPACE_PLACEHOLDER_SEGMENT = ".zxcz-remote";

export function isRemoteWorkspacePlaceholderPath(targetPath: string | null | undefined): boolean {
  if (!targetPath) return false;
  return targetPath.split(/[\\/]/).includes(REMOTE_WORKSPACE_PLACEHOLDER_SEGMENT);
}
