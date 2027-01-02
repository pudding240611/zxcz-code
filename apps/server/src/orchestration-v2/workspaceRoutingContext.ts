import type { OrchestrationV2AppThread, ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";

/** Where a thread's work runs, and the drivers its workspace binding rules out. */
export const makeWorkspaceRoutingContext = Effect.gen(function* () {
  const projectServiceOption = yield* Effect.serviceOption(ProjectService.ProjectService);
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const mcpSessionRegistryOption = yield* Effect.serviceOption(
    McpSessionRegistry.McpSessionRegistry,
  );

  return Effect.fnUntraced(function* (
    threadId: OrchestrationV2AppThread["id"],
    thread: OrchestrationV2AppThread,
  ): Effect.fn.Return<{
    readonly remoteWorkspace: boolean;
    readonly disallowedDrivers: ReadonlyArray<ProviderDriverKind>;
  }> {
    let remoteWorkspace =
      (Option.isSome(mcpSessionRegistryOption) &&
        mcpSessionRegistryOption.value.remoteRoutes instanceof RemoteBinding.RemoteRoutes &&
        mcpSessionRegistryOption.value.remoteRoutes.isKnownRemote(threadId)) ||
      RemoteBinding.isRemotePlaceholderPath(thread.worktreePath);
    let projectCwd: string | undefined;
    if (Option.isSome(projectServiceOption)) {
      const project = yield* projectServiceOption.value
        .getById(thread.projectId, { includeDeleted: true })
        .pipe(Effect.option);
      if (Option.isNone(project)) {
        remoteWorkspace = true;
      } else {
        projectCwd = Option.getOrUndefined(project.value)?.workspaceRoot;
        if (RemoteBinding.isRemotePlaceholderPath(projectCwd)) {
          remoteWorkspace = true;
        }
      }
    }
    let disallowedDrivers: ReadonlyArray<ProviderDriverKind> = [];
    if (Option.isSome(serverConfigOption) && Option.isSome(fsOption) && Option.isSome(pathOption)) {
      const bindings = yield* RemoteBinding.loadBindings().pipe(
        Effect.provideService(ServerConfig.ServerConfig, serverConfigOption.value),
        Effect.provideService(FileSystem.FileSystem, fsOption.value),
        Effect.provideService(Path.Path, pathOption.value),
        Effect.option,
      );
      if (Option.isNone(bindings)) {
        remoteWorkspace = true;
      } else {
        disallowedDrivers = RemoteBinding.extractBindingDisallowedProviders(
          bindings.value,
          thread.projectId,
        );
        if (
          RemoteBinding.isRemoteProjectOrPlaceholder(
            bindings.value,
            thread.projectId,
            projectCwd,
            thread.worktreePath,
          )
        ) {
          remoteWorkspace = true;
        }
      }
    }
    return { remoteWorkspace, disallowedDrivers };
  });
});
