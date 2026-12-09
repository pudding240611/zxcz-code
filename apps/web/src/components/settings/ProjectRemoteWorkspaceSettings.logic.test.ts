import { EnvironmentId } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vite-plus/test";

import {
  projectRemoteWorkspaceLocation,
  remoteWorkspaceConfigUpdate,
} from "./ProjectRemoteWorkspaceSettings.logic";

it("scopes the settings destination to the selected checkout", () => {
  const environmentId = EnvironmentId.make("remote");
  expect(
    projectRemoteWorkspaceLocation("group", {
      environmentId,
      physicalProjectKey: "remote:/work/project",
    }),
  ).toEqual({
    to: "/settings/projects",
    search: { project: "group", machine: environmentId, checkout: "remote:/work/project" },
    hash: "project-remote-workspace",
    hashScrollIntoView: false,
  });
});

it("omits a blank credential from endpoint updates and redacts replacements", () => {
  const saved = "https://old.example.test";
  expect(remoteWorkspaceConfigUpdate(saved, saved, " ")).toBeNull();
  expect(remoteWorkspaceConfigUpdate(null, " ", "replacement")).toBeNull();
  expect(remoteWorkspaceConfigUpdate(saved, " https://new.example.test ", "")).toEqual({
    action: "update",
    endpoint: "https://new.example.test",
  });
  const replacement = remoteWorkspaceConfigUpdate(saved, saved, " replacement ");
  expect(replacement).toEqual({
    action: "update",
    expectedOrigin: saved,
    pat: Redacted.make("replacement"),
  });
  expect(remoteWorkspaceConfigUpdate(saved, "https://new.example.test", "replacement")).toEqual({
    action: "update",
    endpoint: "https://new.example.test",
    expectedOrigin: saved,
    pat: Redacted.make("replacement"),
  });
  expect(JSON.stringify(replacement)).not.toContain("replacement");
});
