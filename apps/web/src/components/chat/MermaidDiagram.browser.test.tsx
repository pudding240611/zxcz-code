import { render as renderPele } from "pele";
import { describe, expect, it } from "vite-plus/test";

import {
  hasExternalSvgReference,
  sanitizeDiagramSvg,
  sanitizeMathDiagramSvg,
} from "./MermaidDiagram";

function serializeFragment(node: Node): string {
  const container = document.createElement("div");
  container.append(node.cloneNode(true));
  return container.innerHTML;
}

describe("MermaidDiagram SVG sanitization", () => {
  it("blocks external URL references, forbidden tags, and inline style attributes", () => {
    const malicious =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
      "<script>alert(1)</script>" +
      '<style>@import url("https://evil.example/a.css");</style>' +
      '<filter id="f"><feImage xlink:href="https://evil.example/pixel.png" href="https://evil.example/pixel2.png"/></filter>' +
      '<foreignObject width="100" height="100"><img src="https://evil.example/fo.png"/></foreignObject>' +
      '<rect width="10" height="10" style="background:url(https://evil.example/bg.png)" fill="url(https://evil.example/grad)" filter="url(http://evil.example/f#x)" onclick="alert(1)"/>' +
      '<use xlink:href="https://evil.example/sprite.svg#a" href="https://evil.example/sprite.svg#b"/>' +
      "</svg>";

    const html = serializeFragment(sanitizeDiagramSvg(malicious));
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<style");
    expect(html).not.toContain("feimage");
    expect(html).not.toContain("feImage");
    expect(html).not.toContain("foreignobject");
    expect(html).not.toContain("foreignObject");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("xlink:href");
    expect(html).not.toContain("onclick");
  });

  it("preserves safe Pele diagram geometry and theme variables without style attributes", () => {
    const { svg } = renderPele("flowchart LR\n  A[Client] --> B[Server]", {
      links: false,
      images: false,
    });
    const html = serializeFragment(sanitizeDiagramSvg(svg));
    expect(html).toContain("<svg");
    expect(html).toContain("Client");
    expect(html).toContain("Server");
    expect(html).not.toContain("style=");
    expect(html).toContain("var(--pele-");
    expect(html).toContain('rx="4"');
  });

  it("sanitizes math diagrams while stripping feImage, script, style, and external URLs", () => {
    const mathSvg =
      '<svg xmlns="http://www.w3.org/2000/svg">' +
      '<feImage href="https://evil.example/m.png"/>' +
      "<script>alert(1)</script>" +
      '<foreignObject width="100" height="40"><div style="background:url(https://evil.example/bg.png)"><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math></div></foreignObject>' +
      "</svg>";

    const html = serializeFragment(sanitizeMathDiagramSvg(mathSvg));
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("feimage");
    expect(html).not.toContain("feImage");
    expect(html).not.toContain("style=");
    expect(html).toContain("<math");
  });

  it("detects external SVG references linearly", () => {
    expect(hasExternalSvgReference("url(https://evil.example/x.png)")).toBe(true);
    expect(hasExternalSvgReference("url('http://evil.example/x.png')")).toBe(true);
    expect(hasExternalSvgReference("url(//evil.example/x.png)")).toBe(true);
    expect(hasExternalSvgReference("@import url('x.css')")).toBe(true);
    expect(hasExternalSvgReference("url(#local-marker)")).toBe(false);
    expect(hasExternalSvgReference("var(--pele-surface, #f3f3f3)")).toBe(false);
  });
});
