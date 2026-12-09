import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  MemoryId,
  MemoryRpcError,
  ProjectId,
  type MemoryDetail,
  type MemorySearchResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { memoryEnvironment } from "../../state/memory";
import { ProjectMemorySettings } from "./MemorySettings";

vi.mock("../../state/memory", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const write = { label: "test-memory-write", permissionAtom: () => allowed };
  return {
    memoryEnvironment: {
      canRead: () => allowed,
      policy: () => Atom.make(AsyncResult.initial(false)),
      list: () => Atom.make(AsyncResult.initial(false)),
      search: () => Atom.make(AsyncResult.initial(false)),
      detail: () => Atom.make(AsyncResult.initial(false)),
      save: write,
      update: { ...write },
      archive: write,
      restore: write,
      consolidate: write,
      setPolicy: write,
    },
  };
});

it("keeps the memory editor open when a newer revision arrives and can load the latest version", async () => {
  const environmentId = EnvironmentId.make("one");
  const projectId = ProjectId.make("project");
  const id = MemoryId.make("193193d6-88bc-4efd-82ce-6916fd17011d");
  const timestamp = "2026-11-01T00:00:00Z";
  const note = {
    scope: "project",
    projectId,
    id,
    lineageId: id,
    title: "Build preference",
    content: "<strong>Plain text</strong>",
    kind: "preference",
    status: "active",
    pinned: false,
    confidence: "medium",
    topics: [],
    revision: 1,
    source: { kind: "user" },
    supersedesId: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies MemoryDetail;
  const registry = AtomRegistry.make();
  const detail = Atom.make(AsyncResult.success<MemoryDetail>(note));
  const list = Atom.make(
    AsyncResult.success({ memories: [{ ...note, excerpt: note.content }], nextCursor: null }),
  );
  using _detail = vi.spyOn(memoryEnvironment, "detail").mockReturnValue(detail);
  using _list = vi.spyOn(memoryEnvironment, "list").mockReturnValue(list);
  const result = Atom.make(
    AsyncResult.success({ ...AsyncResult.getOrThrow(registry.get(list)), approximate: false }),
  );
  using search = vi.spyOn(memoryEnvironment, "search").mockReturnValue(result);
  const member = {
    environmentId,
    id: projectId,
    physicalProjectKey: "one:project",
    workspaceRoot: "/workspace/project",
    environmentLabel: "One",
    title: "Project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies SidebarProjectGroupMember;
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ProjectMemorySettings members={[member]} />
    </RegistryContext.Provider>,
  );
  const searchBox = screen.getByRole("searchbox", { name: "Search memory" });
  await searchBox.fill("検索");
  await act(() =>
    searchBox.element().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })),
  );
  await act(() => searchBox.element().closest("form")?.requestSubmit());
  expect(search).not.toHaveBeenCalled();
  await act(() =>
    searchBox.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
  );
  await screen.getByRole("button", { name: "Search", exact: true }).click();
  expect(search).toHaveBeenCalledWith(environmentId, expect.objectContaining({ query: "検索" }));
  await screen.getByRole("button", { name: "Open memory Build preference" }).click();
  const text = page.getByRole("textbox", { name: "Memory text" });
  await expect.element(text).toHaveValue("<strong>Plain text</strong>");
  await text.fill("Local edit");
  await act(() =>
    registry.set(
      detail,
      AsyncResult.success({ ...note, content: "Edited on mobile", revision: 2 }),
    ),
  );
  await expect.element(text).toHaveValue("Local edit");
  await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Use latest version" }).click();
  await expect.element(text).toHaveValue("Edited on mobile");
});

it("returns to the first search page on Refresh and when a cursor is invalidated", async () => {
  const environmentId = EnvironmentId.make("one");
  const projectId = ProjectId.make("project");
  const timestamp = "2026-11-01T00:00:00Z";
  const member = {
    environmentId,
    id: projectId,
    physicalProjectKey: "one:project",
    workspaceRoot: "/workspace/project",
    environmentLabel: "One",
    title: "Project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies SidebarProjectGroupMember;
  const registry = AtomRegistry.make();
  const firstPage = Atom.make(
    AsyncResult.success<MemorySearchResult>({
      memories: [],
      nextCursor: "cursor",
      approximate: false,
    }),
  );
  const nextPage = Atom.make<AsyncResult.AsyncResult<MemorySearchResult, MemoryRpcError>>(
    AsyncResult.success({ memories: [], nextCursor: null, approximate: false }),
  );
  using search = vi
    .spyOn(memoryEnvironment, "search")
    .mockImplementation((_id, input) => (input.cursor === undefined ? firstPage : nextPage));
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ProjectMemorySettings members={[member]} />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("searchbox", { name: "Search memory" }).fill("build");
  await screen.getByRole("button", { name: "Search", exact: true }).click();
  const next = screen.getByRole("button", { name: "Next page" });
  const previous = screen.getByRole("button", { name: "Previous page" });
  await next.click();
  await expect.element(previous).toBeEnabled();
  await screen.getByRole("button", { name: "Refresh", exact: true }).last().click();
  await expect.element(previous).not.toBeEnabled();
  expect(search.mock.lastCall?.[1]).not.toHaveProperty("cursor");

  await next.click();
  await expect.element(previous).toBeEnabled();
  await act(() =>
    registry.set(
      nextPage,
      AsyncResult.failure(Cause.fail(new MemoryRpcError({ reason: "invalid_input" }))),
    ),
  );
  await expect.element(previous).not.toBeEnabled();
  expect(search.mock.lastCall?.[1]).not.toHaveProperty("cursor");
});

it("displays consolidation provenance on memory detail", async () => {
  const environmentId = EnvironmentId.make("one");
  const projectId = ProjectId.make("project");
  const timestamp = "2026-11-01T00:00:00Z";
  const mergedId = MemoryId.make("293193d6-88bc-4efd-82ce-6916fd17011d");
  const src1Id = MemoryId.make("393193d6-88bc-4efd-82ce-6916fd17011d");
  const src2Id = MemoryId.make("493193d6-88bc-4efd-82ce-6916fd17011d");
  const merged = {
    id: mergedId,
    scope: "project",
    projectId,
    title: "Consolidated note",
    content: "Line one\nLine two",
    kind: "lesson",
    status: "active",
    pinned: false,
    confidence: "medium",
    topics: ["testing"],
    revision: 1,
    source: { kind: "user" },
    lineageId: mergedId,
    supersedesId: null,
    consolidatedFromIds: [src1Id, src2Id],
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies MemoryDetail;
  const registry = AtomRegistry.make();
  const detail = Atom.make(AsyncResult.success<MemoryDetail>(merged));
  const list = Atom.make(
    AsyncResult.success({ memories: [{ ...merged, excerpt: merged.content }], nextCursor: null }),
  );
  using _detail = vi.spyOn(memoryEnvironment, "detail").mockReturnValue(detail);
  using _list = vi.spyOn(memoryEnvironment, "list").mockReturnValue(list);
  const member = {
    environmentId,
    id: projectId,
    physicalProjectKey: "one:project",
    workspaceRoot: "/workspace/project",
    environmentLabel: "One",
    title: "Project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies SidebarProjectGroupMember;
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ProjectMemorySettings members={[member]} />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "Open memory Consolidated note" }).click();
  await expect.element(page.getByText(`Consolidated from: ${src1Id}, ${src2Id}`)).toBeVisible();
});
