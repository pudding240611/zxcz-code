import { createFileRoute } from "@tanstack/react-router";

import { DispatchPage } from "../components/dispatch/DispatchPage";

export const Route = createFileRoute("/_chat/dispatch")({
  validateSearch: (raw: Record<string, unknown>): { env?: string; project?: string } => ({
    ...(typeof raw.env === "string" && raw.env ? { env: raw.env } : {}),
    ...(typeof raw.project === "string" && raw.project ? { project: raw.project } : {}),
  }),
  component: DispatchRoute,
});

function DispatchRoute() {
  const { env, project } = Route.useSearch();
  return (
    <DispatchPage
      key={JSON.stringify([env, project])}
      initialEnvironment={env}
      initialProject={project}
    />
  );
}
