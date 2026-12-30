/// <reference types="node" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface MockDiagramFile {
  content: string;
  lastModified: number;
}

const mocks = vi.hoisted(() => ({
  directories: new Set<string>(),
  files: new Map<string, MockDiagramFile>(),
  listCalls: vi.fn<(uri: string) => void>(),
  now: 1_800_000_000_000,
}));

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;

    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }

    get exists(): boolean {
      return mocks.directories.has(this.uri);
    }

    create(): void {
      mocks.directories.add(this.uri);
    }

    delete(): void {
      mocks.directories.delete(this.uri);
    }

    list(): Array<File> {
      mocks.listCalls(this.uri);
      const prefix = `${this.uri}/`;
      return [...mocks.files.keys()]
        .filter((uri) => uri.startsWith(prefix) && !uri.slice(prefix.length).includes("/"))
        .map((uri) => new File(uri));
    }
  }

  class File {
    readonly uri: string;

    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }

    get lastModified(): number | null {
      return mocks.files.get(this.uri)?.lastModified ?? null;
    }

    get modificationTime(): number | null {
      return this.lastModified;
    }

    create(): void {
      const lastSlash = this.uri.lastIndexOf("/");
      if (lastSlash > 0) {
        mocks.directories.add(this.uri.slice(0, lastSlash));
      }
    }

    async write(data: string): Promise<void> {
      mocks.files.set(this.uri, { content: data, lastModified: mocks.now });
    }

    delete(): void {
      mocks.files.delete(this.uri);
    }
  }

  return { Directory, File, Paths: { cache: "file:///cache" } };
});

vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  PixelRatio: { get: () => 2 },
  Platform: { OS: "ios" },
  Pressable: "Pressable",
  StyleSheet: { create: <T>(styles: T) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("react-native-svg", () => ({
  parse: vi.fn(),
  Svg: "Svg",
  SvgXml: "SvgXml",
}));

vi.mock("../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: () => null,
}));

vi.mock("../lib/copyTextWithHaptic", () => ({
  copyTextWithHaptic: vi.fn(),
}));

vi.mock("./CodeBlockFrame", () => ({
  CodeBlockFrame: () => null,
  CodeBlockHeaderButton: () => null,
}));

import { LEGACY_DIAGRAM_RETENTION_MS, writeDiagramImage } from "./MermaidCodeBlock";

const LEGACY_DIAGRAM_DIR = "file:///cache/t3-diagrams";
const DIAGRAM_DIR = "file:///cache/zxcz-diagrams";

describe("MermaidCodeBlock legacy diagram cache cleanup", () => {
  beforeEach(() => {
    mocks.directories.clear();
    mocks.files.clear();
    mocks.listCalls.mockReset();
    mocks.now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => mocks.now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rechecks legacy diagrams on subsequent exports in the same process and removes the directory once empty", async () => {
    const expiredLegacyUri = `${LEGACY_DIAGRAM_DIR}/expired.png`;
    const recentLegacyUri = `${LEGACY_DIAGRAM_DIR}/recent.png`;
    mocks.directories.add(LEGACY_DIAGRAM_DIR);
    mocks.files.set(expiredLegacyUri, {
      content: "old",
      lastModified: mocks.now - LEGACY_DIAGRAM_RETENTION_MS - 1_000,
    });
    mocks.files.set(recentLegacyUri, {
      content: "recent",
      lastModified: mocks.now - 10_000,
    });

    // First export removes already-expired legacy files while retaining recent (<24h) ones.
    const firstUri = await writeDiagramImage("<svg>one</svg>", "Zmlyc3Q=");
    expect(firstUri.startsWith(`${DIAGRAM_DIR}/`)).toBe(true);
    expect(mocks.files.has(expiredLegacyUri)).toBe(false);
    expect(mocks.files.has(recentLegacyUri)).toBe(true);
    expect(mocks.directories.has(LEGACY_DIAGRAM_DIR)).toBe(true);

    // Advance time in the same process past 24h so the previously retained legacy file expires.
    mocks.now += LEGACY_DIAGRAM_RETENTION_MS;
    const secondUri = await writeDiagramImage("<svg>two</svg>", "c2Vjb25k");
    expect(secondUri.startsWith(`${DIAGRAM_DIR}/`)).toBe(true);
    expect(mocks.files.has(recentLegacyUri)).toBe(false);
    expect(mocks.directories.has(LEGACY_DIAGRAM_DIR)).toBe(false);

    // Subsequent exports skip listing once the legacy directory has been removed.
    mocks.listCalls.mockClear();
    await writeDiagramImage("<svg>three</svg>", "dGhpcmQ=");
    expect(mocks.listCalls).not.toHaveBeenCalled();
  });
});
