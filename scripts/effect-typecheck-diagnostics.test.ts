// @effect-diagnostics nodeBuiltinImport:off - Drives the real compiler against disposable projects.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

const repo = NodePath.resolve(import.meta.dirname, "..");
const vp = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
const effect = NodePath.dirname(NodeURL.fileURLToPath(import.meta.resolve("effect/package.json")));

it.each(["clean", "type error", "promoted rule", "unknown option", "output pressure"] as const)(
  "summarizes only the noisy suggestion (%s)",
  async (scenario) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-typecheck-"));
    const suggestions = scenario === "output pressure" ? 1000 : 1;
    const hasTypeError = scenario === "type error" || scenario === "output pressure";
    try {
      const nodeModules = NodePath.join(root, "node_modules");
      await NodeFSP.mkdir(nodeModules);
      await NodeFSP.symlink(effect, NodePath.join(nodeModules, "effect"), "junction");
      await Promise.all([
        NodeFSP.writeFile(NodePath.join(root, "package.json"), JSON.stringify({ type: "module" })),
        NodeFSP.writeFile(
          NodePath.join(root, "tsconfig.json"),
          JSON.stringify({
            extends: NodePath.join(repo, "tsconfig.base.json"),
            compilerOptions: {
              types: [],
              ...(scenario === "promoted rule"
                ? {
                    plugins: [
                      {
                        name: "@effect/language-service",
                        diagnosticSeverity: { schemaClassMissingBrand: "error" },
                      },
                    ],
                  }
                : {}),
            },
            files: ["fixture.ts"],
          }),
        ),
        NodeFSP.writeFile(
          NodePath.join(root, "fixture.ts"),
          [
            'import * as Schema from "effect/Schema";',
            ...Array.from(
              { length: suggestions },
              (_, i) =>
                `export class Unbranded${i} extends Schema.TaggedError<Unbranded${i}>()("Unbranded${i}", { message: Schema.String }) {}`,
            ),
            ...(hasTypeError ? ['export const wrong: number = "not a number";'] : []),
          ].join("\n"),
        ),
      ]);
      const result = NodeChildProcess.spawnSync(
        HostProcess.ExecutablePath.defaultValue(),
        scenario === "unknown option"
          ? [
              NodePath.join(repo, "apps/server/scripts/typecheck.ts"),
              "--project",
              root,
              "--unknown(1,2): suggestion TS377141: text",
            ]
          : [vp, "run", "--no-cache", "typecheck", "--project", root],
        { cwd: NodePath.join(repo, "apps/server"), encoding: "utf8", timeout: 20_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      const output = result.stdout + result.stderr;
      if (scenario === "unknown option") {
        expect(result.status, output).not.toBe(0);
        expect(output).toMatch(/error TS5023:.*suggestion TS377141:/);
        return;
      }
      if (scenario === "clean") {
        expect(result.status, output).toBe(0);
      } else {
        expect(result.status, output).not.toBe(0);
        expect(output.match(/error TS\d+:/g)).toEqual([
          hasTypeError ? "error TS2322:" : "error TS377141:",
        ]);
      }
      expect(output).not.toContain("suggestion TS377141:");
      if (scenario !== "promoted rule") {
        expect(output).toContain(
          `${suggestions} TS377141 suggestion${suggestions === 1 ? "" : "s"} hidden.`,
        );
      }
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
