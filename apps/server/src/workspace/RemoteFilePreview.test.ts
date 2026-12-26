import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect, vi } from "vite-plus/test";

import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import { readRemoteFilePreview } from "./RemoteFilePreview.ts";

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-preview-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("remote file preview", (it) => {
  it.effect("reads one bound file and discards unsafe results", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig;
      const cwd = path.join(yield* fs.realPath(config.stateDir), ".zxcz-remote", "fixture");
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* fs.chmod(cwd, 0o555);
      yield* fs.makeDirectory(config.secretsDir, { recursive: true });
      const tokenPath = path.join(config.secretsDir, "workspace-fixture.token");
      yield* fs.writeFileString(tokenPath, "test-remote-preview-token");
      yield* fs.chmod(tokenPath, 0o600);
      yield* fs.writeFileString(
        path.join(config.stateDir, remoteWorkspaceBindingFile),
        JSON.stringify({
          projects: {
            fixture: {
              workspaceKind: "remote",
              backend: "mcp",
              mcpEndpoint: "http://127.0.0.1:9999/mcp",
              remoteProject: "agent:fixture-runner:bound-fixture",
              runnerId: "fixture-runner",
              access: "write",
            },
          },
        }),
      );

      const fixtures = {
        "src/main.ts": { text: "fixture-runner\nAuthorization: Bearer fixture-value\n" },
        "invalid.txt": { text: "bad\0text" },
        "partial.txt": { text: "partial", has_more: true },
        "oversized.txt": { text: "🟦".repeat(180 * 256 + 1) },
      };
      const read = vi.fn((path: keyof typeof fixtures) => ({
        items: [{ success: true, output: { has_more: false, ...fixtures[path] } }],
      }));
      const transport: typeof fetch = async (_url, init) => {
        const { id, method, params } = JSON.parse(String(init?.body)) as {
          id: number;
          method: string;
          params?: {
            name: string;
            arguments: { project: string; items: [{ path: keyof typeof fixtures }] };
          };
        };
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        if (method === "initialize") {
          return Response.json({
            id,
            jsonrpc: "2.0",
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {
                tools: {},
                experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
              },
            },
          });
        }
        if (method === "tools/list") {
          return Response.json({
            id,
            jsonrpc: "2.0",
            result: { tools: [{ name: "read_files", inputSchema: { type: "object" } }] },
          });
        }
        expect(method).toBe("tools/call");
        expect(params).toMatchObject({
          name: "read_files",
          arguments: { project: "agent:fixture-runner:bound-fixture", with_line_numbers: false },
        });
        expect(params?.arguments.items).toHaveLength(1);
        return Response.json({
          id,
          jsonrpc: "2.0",
          result: {
            structuredContent: {
              success: true,
              output: read(params!.arguments.items[0].path),
            },
          },
        });
      };

      const preview = (relativePath: string) =>
        readRemoteFilePreview({ cwd, relativePath }, { transport });
      for (const relativePath of [
        "../private.txt",
        "/absolute.txt",
        ".git/config",
        "src/.env.prod",
      ]) {
        expect(yield* Effect.flip(preview(relativePath))).toMatchObject({
          failure: "workspace_path_outside_root",
        });
      }
      expect(read).not.toHaveBeenCalled();
      const file = yield* preview("./src/main.ts");
      expect(file).toMatchObject({ remotePreview: true, truncated: false });
      expect(file.contents).toContain("[redacted-secret]");
      expect(file.contents).not.toMatch(/fixture-runner|fixture-value/);
      expect(yield* Effect.flip(preview("invalid.txt"))).toMatchObject({ failure: "binary_file" });
      for (const relativePath of ["partial.txt", "oversized.txt"]) {
        expect(yield* Effect.flip(preview(relativePath))).toMatchObject({
          failure: "preview_too_large",
        });
      }
    }),
  );
});
