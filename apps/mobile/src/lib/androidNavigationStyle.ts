export type AndroidNavigationStyle = "one-ui" | "material";

export function resolveFloatingTabsEnvFlag(
  current: string | undefined,
  legacy: string | undefined,
): boolean {
  const trimmedCurrent = current?.trim();
  if (trimmedCurrent !== undefined && trimmedCurrent.length > 0) {
    return trimmedCurrent === "1";
  }
  return legacy?.trim() === "1";
}

export function resolveAndroidNavigationStyle(
  preference: AndroidNavigationStyle | undefined,
  manufacturer: string | null,
  previewEnabled: boolean,
): AndroidNavigationStyle {
  return (
    preference ??
    (manufacturer?.toLowerCase() === "samsung" || previewEnabled ? "one-ui" : "material")
  );
}
