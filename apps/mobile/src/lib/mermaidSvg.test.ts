import { render } from "pele";
import { describe, expect, it } from "vite-plus/test";

import {
  hasExternalNativeSvgReference,
  mermaidSvgForNative,
  sanitizeMermaidSvgForNative,
  withDiagramBackground,
} from "./mermaidSvg";

describe("mermaidSvgForNative", () => {
  it("turns Pele's CSS variables and styles into attributes react-native-svg draws", () => {
    const { svg } = render(
      'flowchart LR\n  A[Client] -->|ws| B(Server)\n  B --> C["var(--pele-fg)"]',
      {
        links: false,
        images: false,
      },
    );

    const native = mermaidSvgForNative(svg, {
      "--pele-fg": "#111111",
      "--pele-line": "#222222",
      "--pele-font": "Helvetica",
    });

    expect(native).not.toMatch(/="[^"]*var\(|style=/);
    // A label that reads like a variable keeps its text.
    expect(native).toContain(">var(--pele-fg)<");
    expect(native).toMatch(
      /^<svg[^>]* fill="#111111"[^>]* font-family="Helvetica" font-size="16">/,
    );
    expect(native).toContain('stroke="#222222"');
    // Colors the theme leaves out keep Pele's fallback, and the corner radius becomes geometry.
    expect(native).toContain('fill="#f3f3f3"');
    expect(native).toMatch(/<rect[^>]* rx="4"/);
    // The exported image fills the viewBox before anything else draws.
    expect(withDiagramBackground(native, "#fafafa")).toMatch(
      /^<svg[^>]*><rect x="0" y="0" width="\d+(\.\d+)?" height="\d+(\.\d+)?" fill="#fafafa"\/>/,
    );
  });

  it("strips disallowed tags, event handlers, style attributes, and external URL references offline", () => {
    const malicious =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" style="background:url(https://evil.example/bg.png)">' +
      "<script>alert(1)</script>" +
      '<style>@import url("https://evil.example/a.css");</style>' +
      '<feImage href="https://evil.example/fe.png" xlink:href="https://evil.example/fe2.png"/>' +
      '<foreignObject width="100" height="50"><div><img src="https://evil.example/fo.png"/></div></foreignObject>' +
      '<image xlink:href="https://evil.example/img.png"/>' +
      '<a href="https://evil.example/click"><rect width="10" height="10"/></a>' +
      '<rect width="20" height="20" fill="url(https://evil.example/grad)" filter="url(#local)" onclick="evil()" style="rx:4px;fill:url(http://evil.example/f)"/>' +
      "</svg>";

    const sanitized = mermaidSvgForNative(malicious, {});
    expect(sanitized).not.toContain("<script");
    expect(sanitized).not.toContain("<style");
    expect(sanitized).not.toContain("feImage");
    expect(sanitized).not.toContain("foreignObject");
    expect(sanitized).not.toContain("<image");
    expect(sanitized).not.toContain("<a ");
    expect(sanitized).not.toContain("evil.example");
    expect(sanitized).not.toContain("onclick");
    expect(sanitized).not.toContain("xlink:href");
    expect(sanitized).not.toContain("style=");
    expect(sanitized).toContain('filter="url(#local)"');
    expect(sanitized).toContain('rx="4"');

    expect(
      sanitizeMermaidSvgForNative('<svg><rect fill="url(https://evil.example/x)"/></svg>'),
    ).not.toContain("evil.example");
    expect(hasExternalNativeSvgReference("url(https://evil.example/x)")).toBe(true);
    expect(hasExternalNativeSvgReference("url(#local)")).toBe(false);
  });
});
