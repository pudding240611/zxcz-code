import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useDeadlinePassed } from "../../lib/clock";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  registerHiddenUpdateTap,
  runAppUpdateCheck,
} from "../updates/app-updates";
import {
  checkSideStoreUpdate,
  isSideStoreUpdateCheckAvailable,
  openSideStoreUpdate,
  type SideStoreUpdateCheckResult,
} from "../updates/sidestore-updates";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt("About")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <AppSettingsSection />
        <Text className="text-sm text-foreground-muted">
          <T>
            Unofficial fork of T3 Code, independently maintained by zxcz. T3 Tools, Inc. does not
            endorse or maintain this project.
          </T>
        </Text>
      </ScrollView>
    </SettingsScreen>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const updateInFlight = useRef(false);
  const hiddenUpdateTapCount = useRef(0);

  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const [sideStoreCheck, setSideStoreCheck] = useState<{
    readonly status: "idle" | "checking" | "current" | "available";
    readonly settledUntil: number | null;
    readonly available: Extract<
      SideStoreUpdateCheckResult,
      { readonly status: "available" }
    > | null;
  }>({ status: "idle", settledUntil: null, available: null });
  const sideStoreConfirmationExpired = useDeadlinePassed(sideStoreCheck.settledUntil);
  const sideStoreStatus =
    sideStoreCheck.status === "current" && sideStoreConfirmationExpired
      ? "idle"
      : sideStoreCheck.status;
  const sideStoreUpdateInFlight = useRef(false);
  const sideStoreAvailable = isSideStoreUpdateCheckAvailable();
  const updateCheckAvailable = isAppUpdateCheckAvailable();
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  function promptSideStoreUpdate(
    update: Extract<SideStoreUpdateCheckResult, { readonly status: "available" }>,
  ) {
    const versionText = `${update.latestVersion} (${update.latestBuildVersion})`;
    const message = update.releaseNotes
      ? gt("zxcz Code {version} is available in SideStore.\n\n{notes}", {
          version: versionText,
          notes: update.releaseNotes,
        })
      : gt("zxcz Code {version} is available in SideStore.", {
          version: versionText,
        });
    Dialog.alert(gt("Update available"), message, [
      { text: gt("Later"), style: "cancel" },
      {
        text: gt("Open in SideStore"),
        onPress: () => {
          void openSideStoreUpdate(update);
        },
      },
    ]);
  }

  async function handleSideStoreUpdateCheck() {
    if (sideStoreUpdateInFlight.current) return;
    sideStoreUpdateInFlight.current = true;
    setSideStoreCheck((prev) => ({ ...prev, status: "checking", settledUntil: null }));
    const result = await settlePromise(() => checkSideStoreUpdate());
    sideStoreUpdateInFlight.current = false;
    if (result._tag === "Failure") {
      setSideStoreCheck((prev) => ({
        ...prev,
        status: prev.available ? "available" : "idle",
        settledUntil: null,
      }));
      Dialog.alert(
        gt("Update check failed"),
        errorDisplayMessage(squashAtomCommandFailure(result)) ??
          gt("Could not reach the SideStore source."),
      );
      return;
    }
    if (result.value.status === "available") {
      setSideStoreCheck({
        status: "available",
        settledUntil: null,
        available: result.value,
      });
      promptSideStoreUpdate(result.value);
      return;
    }
    setSideStoreCheck({
      status: "current",
      settledUntil: Date.now() + 3000,
      available: null,
    });
  }

  async function checkForUpdate() {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    // Failures arrive through onFailure; the settled result only matters for unlocking.
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => Dialog.alert(gt("Update failed"), message),
        onStateChange: (state) =>
          setCheckState({
            state,
            settledUntil: state === "current" ? Date.now() + 3000 : null,
          }),
      }),
    );
    updateInFlight.current = false;
  }

  function handleVersionPress() {
    if (!updateCheckAvailable || updateInFlight.current) return;
    const tap = registerHiddenUpdateTap(hiddenUpdateTapCount.current);
    hiddenUpdateTapCount.current = tap.nextCount;
    if (tap.shouldCheck) {
      void checkForUpdate();
    }
  }

  const statusLabel =
    updateState === "checking"
      ? gt("Checking…")
      : updateState === "downloading"
        ? gt("Downloading…")
        : updateState === "ready"
          ? gt("Update ready")
          : updateState === "restarting"
            ? gt("Restarting…")
            : updateState === "current"
              ? gt("Up to date")
              : null;

  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">
        <T>Version</T>
      </Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
        {statusLabel ? (
          <Text className="text-xs text-foreground-muted/70">{statusLabel}</Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <SettingsSection title={gt("App", { $context: "settings section about this mobile app" })}>
      <SettingsRow
        icon="internaldrive"
        label={gt("Client Storage")}
        target="SettingsClientStorage"
      />
      <SettingsRow icon="stethoscope" label={gt("Diagnostics")} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt("Open source licenses")}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsRow icon="doc.text" label={gt("Legal")} fullScreenTarget="SettingsLegal" />
      {sideStoreAvailable ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt("Check for SideStore updates")}
          value={
            sideStoreStatus === "checking"
              ? gt("Checking…")
              : sideStoreStatus === "current"
                ? gt("Up to date")
                : sideStoreStatus === "available" && sideStoreCheck.available
                  ? `${sideStoreCheck.available.latestVersion} (${sideStoreCheck.available.latestBuildVersion})`
                  : undefined
          }
          valuePosition="trailing"
          disabled={sideStoreStatus === "checking"}
          onPress={() => {
            if (sideStoreStatus === "available" && sideStoreCheck.available) {
              promptSideStoreUpdate(sideStoreCheck.available);
              return;
            }
            void handleSideStoreUpdateCheck();
          }}
        />
      ) : null}
      {updateCheckAvailable ? (
        <Pressable
          accessibilityLabel={gt("Version {version}", { version: versionLabel })}
          accessibilityRole="text"
          disabled={busy}
          onPress={handleVersionPress}
        >
          {versionRow}
        </Pressable>
      ) : (
        versionRow
      )}
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
