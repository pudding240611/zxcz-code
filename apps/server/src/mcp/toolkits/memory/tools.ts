import { MemoryId, MemoryKind, OrchestratorMcpFailure } from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as CrossProjectMemory from "../../../memory/CrossProjectMemory.ts";
import * as PrivateMemoryThreads from "../../../memory/PrivateMemoryThreads.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as RemoteWorkspace from "../../../workspace/RemoteWorkspace.ts";
import * as Schema from "effect/Schema";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    McpProviderSessions.McpProviderSessions,
    CrossProjectMemory.CrossProjectMemory,
    PrivateMemoryThreads.PrivateMemoryThreads,
    ProjectionStore.ProjectionStoreV2,
    ThreadManagement.ThreadManagementService,
    RemoteWorkspace.RemoteWorkspace,
  ],
};

export const MemoryToolkit = Toolkit.make(
  Tool.make("memory_search", {
    ...shared,
    description: "Find saved reference notes for this private chat.",
    parameters: Schema.Struct({ query: Schema.String }),
    success: Schema.Struct({
      notice: Schema.String,
      memories: Schema.Array(
        Schema.Struct({
          id: MemoryId,
          revision: Schema.Number,
          scope: Schema.Literals(["project", "global"]),
          kind: MemoryKind,
          title: Schema.String,
          excerpt: Schema.String,
        }),
      ),
    }),
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("memory_save", {
    ...shared,
    description: "Save a reusable project note without credentials.",
    parameters: Schema.Struct({ kind: MemoryKind, title: Schema.String, content: Schema.String }),
    success: Schema.Struct({ id: MemoryId, revision: Schema.Number, created: Schema.Boolean }),
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("memory_forget", {
    ...shared,
    description: "Archive a note this thread saved using its current revision.",
    parameters: Schema.Struct({ id: MemoryId, revision: Schema.Int }),
    success: Schema.Struct({ archived: Schema.Literal(true) }),
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const isMemoryTool = (name: string) => Object.hasOwn(MemoryToolkit.tools, name);
