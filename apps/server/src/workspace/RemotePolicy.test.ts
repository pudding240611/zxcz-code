import { ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  normalizedBinding,
  selectBinding,
  RemoteRoutes,
  type RemoteBinding,
} from "./RemoteBinding.ts";
import { connectWorkspace, workspacePolicy } from "./RemotePolicy.ts";
import { parseWorkspaceJson } from "./RemoteRevision.ts";

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:repo-a",
  runnerId: "seattle",
  access: "write",
};
const project = ProjectId.make("repo");
const root = "/sandbox/.zxcz-remote/repo";
it("pins the runner, rejects missing bindings, worktrees and cross-project children", () => {
  const projects = { repo: binding };
  expect(normalizedBinding({ ...binding, runnerId: "another" })).toBeUndefined();
  expect(
    normalizedBinding({ ...binding, mcpEndpoint: "https://elsewhere.example/mcp" }),
  ).toBeUndefined();
  expect(selectBinding(projects, project, null, root, false)).toEqual(binding);
  expect(() => selectBinding({}, project, null, root, false)).toThrow();
  expect(() => selectBinding(projects, project, null, "/checkout", false)).toThrow();
  expect(() => selectBinding(projects, project, null, root, true)).toThrow();
  expect(() =>
    selectBinding(projects, ProjectId.make("other"), project, "/other", false),
  ).toThrow();
  const child = selectBinding(projects, project, project, root, false);
  expect(child).toEqual({ ...binding, access: "read-only" });
  const policy = workspacePolicy(child!);
  for (const name of ["run_shell", "run_process", "edit_project_files", "apply_patch", "new_tool"])
    expect(() => policy.args(name, {})).toThrow();
  expect(policy.args("read_files", { paths: ["a"] })).toEqual({
    paths: ["a"],
    project: binding.remoteProject,
  });
});
it("denies override aliases, nested routing and path escapes before dispatch", () => {
  const policy = workspacePolicy(binding);
  for (const args of [
    { project: "agent:seattle:other" },
    { project_id: "other" },
    { changes: [{ runnerId: "other" }] },
    { items: [{ project: "other" }] },
    { uri: "webcodex://projects/other" },
    { paths: ["../other"] },
  ]) {
    expect(() => policy.args("edit_project_files", args)).toThrow();
  }
});
it("round trips edited source and uint64 revisions, rejecting invented and foreign placeholders", () => {
  const policy = workspacePolicy(binding);
  const source =
    "USER=runner-person ip=192.168.40.7 uid=501(runner-person) gid=20(staff)\n/Users/alice/personal/file.txt HOSTNAME=box-1 db.local Asia/Shanghai :5173";
  const masked = policy.redact(source) as string;
  expect(masked).not.toMatch(/runner-person|192\.168|alice|box-1|db\.local|Shanghai/);
  const args = {
    changes: [
      {
        path: "config.ts",
        edits: [{ old_text: masked, new_text: masked.replace(":5173", ":5174") }],
      },
    ],
  };
  expect(policy.args("edit_project_files", args)).toMatchObject({
    changes: [
      {
        path: "config.ts",
        edits: [{ old_text: source, new_text: source.replace(":5173", ":5174") }],
      },
    ],
  });
  expect(() => workspacePolicy(binding).args("edit_project_files", args)).toThrow();
  expect(() =>
    policy.args("write_project_file", { content: "__WS_00000000-0000-0000-0000-000000000000__" }),
  ).toThrow();
  expect(() => policy.args("run_shell", { command: masked })).toThrow();
  const revision = parseWorkspaceJson('{"read_revision":18446744073709551615}');
  expect(revision).toEqual({ read_revision: "18446744073709551615" });
  expect(JSON.stringify(policy.args("edit_project_files", revision))).toContain(
    '"read_revision":18446744073709551615',
  );
  expect(() =>
    policy.args("edit_project_files", { read_revision: "18446744073709551616" }),
  ).toThrow();
});
it("fails startup on network loss and upstream rejection", async () => {
  await expect(
    connectWorkspace(binding, "test", async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow();
  await expect(
    connectWorkspace(binding, "test", async () => new Response(null, { status: 401 })),
  ).rejects.toThrow();
});
it("uses direct CLI headers, restricts discovery and prevents concurrent writers and stale access", async () => {
  const forwarded: string[] = [];
  const proxy = await connectWorkspace(binding, "test", async (url, init) => {
    expect(url).toBe(binding.mcpEndpoint);
    expect(init?.headers).toMatchObject({
      "X-WebCodex-MCP-Surface": "cli",
      "X-WebCodex-MCP-Profile": "direct",
      Authorization: "Bearer test",
    });
    const body = String(init?.body);
    forwarded.push(body);
    const request = JSON.parse(body) as { id: number; method: string };
    const result =
      request.method === "tools/list"
        ? {
            tools: ["get_git_status", "read_files", "list_projects"].map((name) => ({
              name,
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" } },
                required: ["project"],
              },
            })),
          }
        : { content: [{ type: "text", text: "ok" }] };
    return Response.json({ id: request.id, jsonrpc: "2.0", result });
  });
  expect(forwarded.at(-1)).toContain(binding.remoteProject);
  const listed = JSON.stringify(await proxy.handle({ method: "tools/list" }));
  expect(listed).not.toContain("list_projects");
  expect(listed).not.toContain('"project"');
  const count = forwarded.length;
  await expect(
    proxy.handle({
      method: "tools/call",
      params: { name: "read_files", arguments: { project: "other" } },
    }),
  ).rejects.toThrow();
  expect(forwarded).toHaveLength(count);
  const routes = new RemoteRoutes();
  const thread = ThreadId.make("one");
  const close = routes.bind(thread, binding, proxy);
  expect(() => routes.bind(ThreadId.make("two"), binding, proxy)).toThrow();
  close();
  expect(routes.get(thread)).toBeNull();
});
