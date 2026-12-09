import { createFileRoute } from "@tanstack/react-router";

import { EnvironmentMemorySettings } from "../components/settings/MemorySettings";

export const Route = createFileRoute("/_chat/settings/memory")({
  component: EnvironmentMemorySettings,
});
