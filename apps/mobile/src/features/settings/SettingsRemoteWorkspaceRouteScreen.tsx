import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { RemoteWorkspaceSection } from "./components/RemoteWorkspaceSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function SettingsRemoteWorkspaceRouteScreen() {
  const gt = useGT();
  const menu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const members = selectedProject?.members.map(({ project }) => project) ?? [];
  const environments =
    selectedProjectKey === null
      ? selectedTargets
      : selectedTargets.filter((entry) =>
          members.some((project) => project.environmentId === entry.environmentId),
        );

  return (
    <SettingsScreen title={gt("WebCodex remote workspaces")} menus={[menu]}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {environments.length === 0 ? (
          <Text className="px-2 text-foreground-muted">
            {selectedProjectKey === null
              ? gt("Use the filter above to select a connected environment.")
              : gt("Select a project with a checkout on a connected environment.")}
          </Text>
        ) : null}
        {environments.map((environment) => {
          const projects = members.filter(
            (project) => project.environmentId === environment.environmentId,
          );
          return (
            <RemoteWorkspaceSection
              key={environment.environmentId}
              environment={environment}
              projects={projects}
              showProjectHint={selectedProjectKey === null}
            />
          );
        })}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
