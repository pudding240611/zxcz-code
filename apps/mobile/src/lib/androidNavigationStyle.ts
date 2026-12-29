export type AndroidNavigationStyle = "one-ui" | "material";

export function resolveFloatingTabsEnvFlag(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const current = env.EXPO_PUBLIC_ZXCZ_FLOATING_TABS?.trim();
  if (current !== undefined && current.length > 0) {
    return current === "1";
  }
  return env.EXPO_PUBLIC_T3_FLOATING_TABS?.trim() === "1";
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
