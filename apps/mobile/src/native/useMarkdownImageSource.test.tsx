import * as Option from "effect/Option";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, error: null }),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: () => ({}) },
  usePreparedConnection: () => Option.none(),
}));
vi.mock("../state/assets", () => ({ assetEnvironment: { createUrl: () => ({}) } }));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => vi.fn(),
}));
vi.mock("@t3tools/client-runtime/state/filesystem", () => ({
  resolveFilesystemReadAccess: () => ({ canReadFiles: true }),
}));

import { EnvironmentId } from "@t3tools/contracts";
import { useMarkdownImageSource } from "./useMarkdownImageSource";

it("blocks direct external http(s) markdown image auto-fetching while allowing inline data URIs", async () => {
  let resolver: ReturnType<typeof useMarkdownImageSource> | null = null;
  function Probe() {
    resolver = useMarkdownImageSource({
      environmentId: EnvironmentId.make("env-1"),
      threadId: null,
      workspaceRoot: null,
    });
    return null;
  }
  renderToStaticMarkup(<Probe />);
  await expect(
    resolver!({ href: "https://tracker.example/pixel.png", alt: null, title: null }),
  ).rejects.toThrow("External Markdown image requires explicit approval");
  await expect(
    resolver!({ href: "http://tracker.example/pixel.png", alt: null, title: null }),
  ).rejects.toThrow("External Markdown image requires explicit approval");
  await expect(
    resolver!({
      href: "data:image/png;base64,iVBORw0KGgo=",
      alt: null,
      title: null,
    }),
  ).resolves.toEqual({ uri: "data:image/png;base64,iVBORw0KGgo=" });
});
