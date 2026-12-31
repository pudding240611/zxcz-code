import DOMPurify from "dompurify";
import type { DiagramType, MathResolver } from "pele/lazy";
import { T, useGT, Var } from "gt-react";
import { use, useState } from "react";

import { serializeCodeBlockToMarkdown } from "../../markdown-clipboard";
import { Button } from "../ui/button";

type Pele = typeof import("pele/lazy");
type PeleLoad = { readonly status: "loaded"; readonly pele: Pele } | { readonly status: "failed" };

let coreLoad: Promise<PeleLoad> | null = null;
// Each diagram type is its own chunk, so a chat with one flowchart loads only
// the flowchart parser and layout.
const diagramLoads = new Map<DiagramType, Promise<PeleLoad>>();

function loadCore(): Promise<PeleLoad> {
  coreLoad ??= import("pele/lazy").then(
    (pele): PeleLoad => ({ status: "loaded", pele }),
    (): PeleLoad => ({ status: "failed" }),
  );
  return coreLoad;
}

function loadDiagramType(pele: Pele, type: DiagramType): Promise<PeleLoad> {
  let load = diagramLoads.get(type);
  if (!load) {
    load = pele.load(type).then(
      (): PeleLoad => ({ status: "loaded", pele }),
      (): PeleLoad => ({ status: "failed" }),
    );
    diagramLoads.set(type, load);
  }
  return load;
}

function detectDiagramType(pele: Pele, source: string): DiagramType | null {
  try {
    return pele.detectType(source);
  } catch {
    return null;
  }
}

let mathLoad: Promise<MathResolver | null> | null = null;

// Pele has no typesetter, so $$...$$ labels go through the KaTeX the chat
// already uses for math. It only loads for diagrams that contain math.
function loadMath(): Promise<MathResolver | null> {
  mathLoad ??= import("katex").then(
    ({ default: katex }) => {
      const typeset = new Map<string, ReturnType<MathResolver>>();
      let probe: HTMLDivElement | null = null;
      // Pele calls this on every layout, including resizes.
      return (tex, size) => {
        const key = `${size}:${tex}`;
        if (typeset.has(key)) return typeset.get(key);
        let markup: ReturnType<MathResolver> = null;
        try {
          if (!probe) {
            probe = document.createElement("div");
            probe.style.cssText =
              "position:absolute;left:-9999px;visibility:hidden;display:inline-block;white-space:nowrap";
            document.body.append(probe);
          }
          probe.style.fontSize = `${size}px`;
          probe.innerHTML = katex.renderToString(tex, {
            displayMode: true,
            output: "mathml",
            throwOnError: true,
            // No \href, \url, \htmlClass, or other commands that emit active HTML.
            trust: false,
            strict: "ignore",
            maxSize: 20,
            maxExpand: 1000,
          });
          const expression = probe.querySelector("math");
          // The annotation repeats the TeX source; the sanitizer would keep its text.
          expression?.querySelector("annotation")?.remove();
          if (expression) {
            const { width, height } = expression.getBoundingClientRect();
            markup = { html: expression.outerHTML, width, height };
          }
        } catch {
          // Unsupported TeX stays readable as its source.
        }
        typeset.set(key, markup);
        return markup;
      };
    },
    () => null,
  );
  return mathLoad;
}

// MathML element types KaTeX emits, without annotation (the resolver removes it),
// semantics (only a wrapper, so its content is kept), and mglyph (an image).
const KATEX_MATHML_TAGS = new Set([
  "math",
  "menclose",
  "mfrac",
  "mi",
  "mlabeledtr",
  "mn",
  "mo",
  "mover",
  "mpadded",
  "mphantom",
  "mroot",
  "mrow",
  "mspace",
  "msqrt",
  "mstyle",
  "msub",
  "msubsup",
  "msup",
  "mtable",
  "mtd",
  "mtext",
  "mtr",
  "munder",
  "munderover",
]);
// Presentation attributes KaTeX sets on those elements. The profiles already
// cover class, style, width, height, display, and xmlns.
const KATEX_MATHML_ATTRIBUTES = new Set([
  "accent",
  "accentunder",
  "columnalign",
  "columnlines",
  "columnspacing",
  "depth",
  "displaystyle",
  "fence",
  "largeop",
  "linebreak",
  "linethickness",
  "lspace",
  "mathbackground",
  "mathcolor",
  "mathsize",
  "mathvariant",
  "maxsize",
  "minsize",
  "notation",
  "rowlines",
  "rowspacing",
  "rspace",
  "scriptlevel",
  "separator",
  "stretchy",
  "voffset",
]);

let purifier: ReturnType<typeof DOMPurify> | null = null;

const EXTERNAL_URL_FUNC_PATTERN = /url\s*\(\s*['"]?\s*(?!#)/i;
const EXTERNAL_SCHEME_PATTERN = /(?:^|[\s,(;'"])(?:https?:|\/\/|data:|javascript:|vbscript:)/i;
const FORBIDDEN_SVG_TAGS = new Set([
  "a",
  "script",
  "style",
  "image",
  "feimage",
  "iframe",
  "object",
  "embed",
  "link",
  "meta",
  "base",
]);
const FORBIDDEN_SVG_ATTRS = new Set(["style", "href", "xlink:href", "src", "srcset"]);
const SAFE_PELE_VAR_VALUE_PATTERN = /^[#a-zA-Z0-9(),.%\s_-]+$/;

/** Linear check for external URI references or CSS imports that could leak client IP. */
export function hasExternalSvgReference(value: string): boolean {
  const normalized = value.replace(/[\u0000-\u0020]+/g, " ").trim();
  if (normalized.length === 0) return false;
  if (/@import\b/i.test(normalized) || /expression\s*\(/i.test(normalized)) return true;
  if (EXTERNAL_URL_FUNC_PATTERN.test(normalized)) return true;
  return EXTERNAL_SCHEME_PATTERN.test(normalized);
}

function parseSafePeleStyleDeclarations(style: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const part of style.split(";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const name = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (!name || !value || hasExternalSvgReference(value)) continue;
    declarations.set(name, value);
  }
  return declarations;
}

/**
 * Pele puts internal CSS variables (`--_s: var(--pele-surface, #f3f3f3)`) and `rx` in inline
 * `style` attributes. Resolve safe Pele declarations into SVG attributes before DOMPurify strips
 * every `style` attribute so theming works without allowing arbitrary inline styles.
 */
function inlineSafePeleStyles(svg: string): string {
  const rootMatch = /^<svg\b[^>]*>/.exec(svg);
  if (!rootMatch) return svg;
  const rootTag = rootMatch[0];
  const rootStyleMatch = /\sstyle="([^"]*)"/.exec(rootTag);
  const declared = rootStyleMatch
    ? parseSafePeleStyleDeclarations(rootStyleMatch[1]!)
    : new Map<string, string>();

  const resolveVar = (value: string, depth = 0): string => {
    if (depth > 6 || hasExternalSvgReference(value)) return "";
    return value.replace(
      /var\((--_[\w-]+)(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g,
      (_match, name: string, fallback: string | undefined) => {
        const mapped = declared.get(name);
        if (mapped && SAFE_PELE_VAR_VALUE_PATTERN.test(mapped)) {
          return resolveVar(mapped, depth + 1);
        }
        return fallback ? resolveVar(fallback, depth + 1) : "";
      },
    );
  };

  const body = svg
    .slice(rootTag.length)
    .replace(/\sstyle="([^"]*)"/g, (_match, styleValue: string) => {
      const attrs: string[] = [];
      for (const [name, rawVal] of parseSafePeleStyleDeclarations(styleValue)) {
        if (name !== "rx" && name !== "ry") continue;
        const resolved = resolveVar(rawVal);
        const numeric = /^(?:var\(--pele-radius,\s*)?(-?[\d.]+)(?:px)?\)?$/.exec(resolved)?.[1];
        if (numeric) attrs.push(` ${name}="${numeric}"`);
      }
      return attrs.join("");
    });

  return (rootTag + body).replace(
    /(\s[\w:-]+=")([^"]*)"/g,
    (match, prefix: string, value: string) => {
      if (!value.includes("var(--_")) return match;
      const resolved = resolveVar(value);
      return resolved && !hasExternalSvgReference(resolved) ? `${prefix}${resolved}"` : match;
    },
  );
}

function stripExternalSvgReferences(root: ParentNode, allowForeignObject: boolean): void {
  const stack: Array<Element> = [...root.children];
  while (stack.length > 0) {
    const element = stack.pop()!;
    const tag = element.tagName.toLowerCase();
    if (
      FORBIDDEN_SVG_TAGS.has(tag) ||
      (!allowForeignObject && tag === "foreignobject") ||
      (!allowForeignObject && tag === "img")
    ) {
      element.remove();
      continue;
    }
    for (const attr of Array.from(element.attributes)) {
      const name = attr.name.toLowerCase();
      if (
        name.startsWith("on") ||
        FORBIDDEN_SVG_ATTRS.has(name) ||
        hasExternalSvgReference(attr.value)
      ) {
        element.removeAttribute(attr.name);
      }
    }
    for (const child of element.children) {
      stack.push(child);
    }
  }
}

// Diagrams can come from untrusted PR descriptions. Pele escapes labels and
// links and images are off, so this is defense in depth against anything that
// could navigate, run script, or fetch remote content.
export function sanitizeDiagramSvg(svg: string): Node {
  purifier ??= DOMPurify(window);
  const fragment = purifier.sanitize(inlineSafePeleStyles(svg), {
    FORBID_ATTR: ["style", "href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "image", "feImage", "foreignObject", "script", "style"],
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
  });
  stripExternalSvgReferences(fragment, false);
  return fragment;
}

// Pele puts MathML labels in a <foreignObject> with an HTML <div> around them.
export function sanitizeMathDiagramSvg(svg: string): Node {
  purifier ??= DOMPurify(window);
  const fragment = purifier.sanitize(inlineSafePeleStyles(svg), {
    // DOMPurify still only accepts <math> under an HTML parent and checks every
    // MathML child's namespace.
    ADD_TAGS: ["foreignObject", ...KATEX_MATHML_TAGS],
    ADD_ATTR: (attribute, tagName) =>
      KATEX_MATHML_TAGS.has(tagName) && KATEX_MATHML_ATTRIBUTES.has(attribute),
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_ATTR: ["style", "href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "img", "image", "feImage", "script", "style"],
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    RETURN_DOM_FRAGMENT: true,
  });
  stripExternalSvgReferences(fragment, true);
  return fragment;
}

// Pele colors diagrams through these, which a standalone image cannot inherit.
const PELE_COLOR_VARIABLES = [
  "--pele-bg",
  "--pele-fg",
  "--pele-muted",
  "--pele-line",
  "--pele-surface",
  "--pele-surface-alt",
  "--pele-border",
  "--pele-accent",
  "--pele-critical",
  ...Array.from({ length: 8 }, (_, index) => `--pele-series-${index + 1}`),
];

let expandedImageUrl: string | null = null;

/**
 * A blob URL, unlike a data URL, passes the desktop connect-src policy that media
 * save and copy actions fetch through.
 */
function diagramImageUrl(svg: SVGSVGElement): string {
  const element = svg.cloneNode(true) as SVGSVGElement;
  const computed = getComputedStyle(svg);
  for (const name of PELE_COLOR_VARIABLES) {
    const value = computed.getPropertyValue(name).trim();
    if (value) element.style.setProperty(name, value);
  }
  element.style.maxWidth = "none";
  element.style.backgroundColor = getComputedStyle(document.body).backgroundColor;
  if (expandedImageUrl) URL.revokeObjectURL(expandedImageUrl);
  expandedImageUrl = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(element)], { type: "image/svg+xml" }),
  );
  return expandedImageUrl;
}

export function MermaidDiagram({
  source,
  onExpand,
}: {
  source: string;
  onExpand: (imageUrl: string) => void;
}) {
  const gt = useGT();
  const [, setAttempt] = useState(0);
  const [renderError, setRenderError] = useState<string | null>(null);
  const trimmedSource = source.trim();
  const core = use(loadCore());
  const type = core.status === "loaded" ? detectDiagramType(core.pele, trimmedSource) : null;
  const load = core.status === "loaded" && type ? use(loadDiagramType(core.pele, type)) : core;
  const math = trimmedSource.includes("$$") ? use(loadMath()) : null;

  // Re-created, and so remounted, whenever the renderer, math support or source changes.
  const mountDiagram = (container: HTMLSpanElement) => {
    if (load.status !== "loaded") return;
    const mounted = load.pele.mount(container, trimmedSource, {
      links: false,
      images: false,
      zoom: false,
      // Keep the author's direction; a wide diagram scales down to fit instead of turning vertical.
      autoDirection: false,
      ...(math ? { math, sanitize: sanitizeMathDiagramSvg } : { sanitize: sanitizeDiagramSvg }),
      onRender: () => setRenderError(null),
      onError: (error) =>
        setRenderError(
          error instanceof Error ? error.message : gt("The diagram could not be rendered."),
        ),
    });
    return () => mounted.destroy();
  };

  if (load.status === "failed") {
    return (
      <DiagramError
        message={gt("The diagram renderer failed to load.")}
        source={source}
        onRetry={() => {
          if (core.status === "failed") coreLoad = null;
          if (type) diagramLoads.delete(type);
          setAttempt((attempt) => attempt + 1);
        }}
      />
    );
  }

  return (
    <div
      className="chat-markdown-mermaid overflow-x-auto"
      data-markdown-mermaid=""
      data-markdown-copy={serializeCodeBlockToMarkdown(source, "mermaid")}
    >
      {renderError ? <DiagramError message={renderError} source={source} /> : null}
      <button
        type="button"
        aria-label={gt("Expand diagram")}
        hidden={renderError !== null}
        className="block w-full cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-ring"
        onClick={(event) => {
          const svg = event.currentTarget.querySelector("svg");
          if (svg) onExpand(diagramImageUrl(svg));
        }}
      >
        <span
          ref={mountDiagram}
          className="flex w-full justify-center [&_svg]:h-auto [&_svg]:max-w-full"
        />
      </button>
    </div>
  );
}

function DiagramError({
  message,
  source,
  onRetry,
}: {
  message: string;
  source: string;
  onRetry?: () => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="m-0 text-xs text-destructive">
          <T>
            Unable to render diagram: <Var>{message}</Var>
          </T>
        </p>
        {onRetry ? (
          <Button type="button" variant="ghost" size="xs" onClick={onRetry}>
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
      <pre
        data-thread-find-ignore
        className="mt-2 mb-0 overflow-auto font-mono text-xs whitespace-pre-wrap"
      >
        {source}
      </pre>
    </div>
  );
}
