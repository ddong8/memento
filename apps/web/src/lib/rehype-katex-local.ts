/**
 * Lightweight HAST math marker plugin + single-instance KaTeX HTML renderer.
 *
 * Why this exists instead of importing `rehype-katex` directly:
 * In this workspace, `mermaid@12` pulls `katex@0.18.x` into the root `node_modules`, while
 * `rehype-katex@7` and `apps/web` pin `katex@0.16.47`, causing npm to install two separate
 * physical copies of `katex@0.16.47`. Importing `katex/contrib/mhchem` from `apps/web` patched
 * `apps/web/node_modules/katex` while `rehype-katex` called `node_modules/rehype-katex/node_modules/katex`,
 * which both doubled the KaTeX client bundle (+262 KB) and broke `\ce{...}` / `\pu{...}` in production.
 *
 * By marking `remark-math` HAST nodes before `rehype-highlight` runs and rendering them with
 * `apps/web`'s single `katex` + `mhchem` instance, we keep one KaTeX singleton, halve bundle size,
 * skip per-formula DOMParser/HAST round-trips, and guarantee `\ce` / `\pu` work in production builds.
 */

export type KatexRenderModule = typeof import("katex").default;

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: {
    className?: unknown;
    [key: string]: unknown;
  };
  children?: HastNode[];
}

function readNodeText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  if (!node.children || node.children.length === 0) return "";
  let out = "";
  for (const child of node.children) {
    out += readNodeText(child);
  }
  return out;
}

function getClasses(node: HastNode): string[] {
  const raw = node.properties?.className;
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  if (typeof raw === "string") return raw.split(/\s+/).filter(Boolean);
  return [];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * HAST transformer that converts `remark-math` (`math-inline`, `math-display`, `language-math`)
 * elements into dedicated `<div data-memento-math="display">` / `<span data-memento-math="...">`
 * nodes BEFORE `rehype-highlight` can touch them.
 */
export function createMathMarkerTransformer() {
  const transformChildren = (children: HastNode[] | undefined) => {
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (!node || node.type !== "element") continue;

      // Block math: `<pre><code class="language-math ...">...</code></pre>`
      if (node.tagName === "pre" && node.children?.length === 1) {
        const onlyChild = node.children[0];
        if (onlyChild?.type === "element" && onlyChild.tagName === "code") {
          const childClasses = getClasses(onlyChild);
          if (
            childClasses.includes("language-math") ||
            childClasses.includes("math-display")
          ) {
            const rawTex = readNodeText(onlyChild);
            children[i] = {
              type: "element",
              tagName: "div",
              properties: {
                className: ["memento-katex-block"],
                "data-memento-math": "display",
              },
              children: [{ type: "text", value: rawTex }],
            };
            continue;
          }
        }
      }

      // Inline or non-`<pre>` display math (e.g. `$$...$$` inside a GFM table cell)
      const classes = getClasses(node);
      const isMathDisplay = classes.includes("math-display");
      const isMathInline = classes.includes("math-inline");
      const isLanguageMath = classes.includes("language-math");
      if (isMathDisplay || isMathInline || isLanguageMath) {
        const rawTex = readNodeText(node);
        children[i] = {
          type: "element",
          tagName: "span",
          properties: {
            className: ["memento-katex-inline"],
            "data-memento-math": isMathDisplay ? "display" : "inline",
          },
          children: [{ type: "text", value: rawTex }],
        };
        continue;
      }

      if (node.children) {
        transformChildren(node.children);
      }
    }
  };

  return function mathMarkerTransformer(tree: HastNode) {
    transformChildren(tree.children);
  };
}

/**
 * Render LaTeX to sanitized KaTeX HTML (`trust: false` blocks unsafe links/HTML directives).
 * Passes a fresh copy of `macros` so `\def`/`\gdef` in one formula cannot leak into others.
 */
export function renderKatexHtml(
  katex: KatexRenderModule,
  tex: string,
  displayMode: boolean,
  macros: Readonly<Record<string, string>>,
  errorColor = "var(--aurora-danger, #DC2626)",
): string {
  try {
    return katex.renderToString(tex, {
      displayMode,
      strict: "ignore",
      throwOnError: false,
      trust: false,
      errorColor,
      macros: { ...macros },
    });
  } catch (err) {
    const title = escapeHtml(String(err));
    return `<span class="katex-error" style="color:${errorColor}" title="${title}">${escapeHtml(tex)}</span>`;
  }
}
