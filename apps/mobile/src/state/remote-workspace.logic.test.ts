import { ProjectId, type RemoteWorkspaceStatus } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vite-plus/test";

import {
  formatRemoteWorkspaceJobTimestamp,
  remoteWorkspaceBinding,
  remoteWorkspaceUpdate,
} from "./remote-workspace.logic";

it("omits a blank token when updating the endpoint", () => {
  const endpoint = "https://webcodex.example.test";
  expect(remoteWorkspaceUpdate(endpoint, undefined, " ")).toBeNull();
  expect(remoteWorkspaceUpdate(endpoint, ` ${endpoint} `, "")).toBeNull();
  expect(remoteWorkspaceUpdate(endpoint, " https://replacement.example.test ", " ")).toEqual({
    action: "update",
    endpoint: "https://replacement.example.test",
  });
});

it("requires an endpoint and wraps a replacement token before building the command input", () => {
  const endpoint = "https://webcodex.example.test";
  expect(remoteWorkspaceUpdate(null, undefined, "test-token")).toBeNull();
  expect(remoteWorkspaceUpdate(endpoint, " ", "test-token")).toBeNull();
  const input = remoteWorkspaceUpdate(endpoint, undefined, " test-token ");
  expect(input).toEqual({
    action: "update",
    expectedOrigin: endpoint,
    pat: Redacted.make("test-token"),
  });
  expect(JSON.stringify(input)).not.toContain("test-token");
  expect(remoteWorkspaceUpdate(null, endpoint, "test-token")).toEqual({
    action: "update",
    endpoint,
    expectedOrigin: null,
    pat: Redacted.make("test-token"),
  });
});

it("distinguishes active, saved but unavailable, and removed project bindings", () => {
  const projectId = ProjectId.make("project");
  const target = "agent:runner:project";
  const status: RemoteWorkspaceStatus = {
    configured: true,
    endpoint: "https://webcodex.example.test",
    patConfigured: true,
    configIssue: null,
    bindings: { [projectId]: target },
  };
  expect(remoteWorkspaceBinding(status, projectId)).toEqual({ target, active: true });
  expect(
    remoteWorkspaceBinding({ ...status, configured: false, patConfigured: false }, projectId),
  ).toEqual({ target, active: false });
  expect(remoteWorkspaceBinding({ ...status, bindings: {} }, projectId)).toBeNull();
  expect(remoteWorkspaceBinding(status, ProjectId.make("constructor"))).toBeNull();
  expect(
    remoteWorkspaceBinding(
      { ...status, trustedSubpaths: { [projectId]: ["packages/app"] } },
      projectId,
    ),
  ).toEqual({
    target,
    active: true,
    trustedSubpaths: ["packages/app"],
  });
});

it("formats validation job timestamps in the cloud server time zone", () => {
  const seconds = 1767225600; // 2026-01-01T00:00:00Z
  expect(formatRemoteWorkspaceJobTimestamp(seconds, "Asia/Shanghai", "en-US")).toBe("1/1, 8:00 AM");
  expect(formatRemoteWorkspaceJobTimestamp(seconds, "America/New_York", "en-US")).toBe(
    "12/31, 7:00 PM",
  );
  expect(formatRemoteWorkspaceJobTimestamp(seconds, "Invalid/Zone", "en-US")).toBe("1/1, 12:00 AM");
  expect(formatRemoteWorkspaceJobTimestamp(null, "Asia/Shanghai", "en-US")).toBeNull();
});
