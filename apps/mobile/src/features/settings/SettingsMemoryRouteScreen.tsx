import { memoryCopy } from "@t3tools/client-runtime/state/memory";
import { useGT, useMessages } from "gt-react-native";

import { AppText } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects } from "../../state/entities";
import { EnvironmentMemorySection } from "./components/MemorySection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function SettingsMemoryRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const menu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const projects = useProjects();
  return (
    <SettingsScreen title={m(memoryCopy.environment)} menus={[menu]}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 py-4"
        keyboardShouldPersistTaps="handled"
      >
        {selectedTargets.length === 0 ? (
          <AppText className="text-foreground-muted">
            {gt("Choose the environment whose memory you want to manage.")}
          </AppText>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentMemorySection
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environment.label}
              projects={projects.filter(
                (project) =>
                  project.environmentId === environment.environmentId && !project.isScratch,
              )}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
