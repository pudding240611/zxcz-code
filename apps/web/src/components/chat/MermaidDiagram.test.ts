import { describe, expect, it } from "vite-plus/test";

import { hasExternalSvgReference } from "./MermaidDiagram";

describe("hasExternalSvgReference", () => {
  it("detects external URL functions, schemes, CSS imports, and expressions", () => {
    expect(hasExternalSvgReference("url(https://evil.example/pixel.png)")).toBe(true);
    expect(hasExternalSvgReference("url('http://evil.example/pixel.png')")).toBe(true);
    expect(hasExternalSvgReference('url("//evil.example/pixel.png")')).toBe(true);
    expect(hasExternalSvgReference("https://evil.example/sprite.svg#a")).toBe(true);
    expect(hasExternalSvgReference("javascript:alert(1)")).toBe(true);
    expect(hasExternalSvgReference("@import url('https://evil.example/a.css')")).toBe(true);
    expect(hasExternalSvgReference("expression(alert(1))")).toBe(true);
  });

  it("allows local fragment references and Pele theme variables", () => {
    expect(hasExternalSvgReference("url(#arrow-marker)")).toBe(false);
    expect(hasExternalSvgReference("var(--pele-surface, #f3f3f3)")).toBe(false);
    expect(hasExternalSvgReference("#1f1f1f")).toBe(false);
    expect(hasExternalSvgReference("none")).toBe(false);
  });
});
