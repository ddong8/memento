"use client";

import { useEffect, useId, useRef, useState } from "react";
import DOMPurify, { type Config as DOMPurifyConfig } from "dompurify";
import { useTheme } from "@/lib/theme-context";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { Icon } from "@/components/aurora/Icon";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

interface MermaidBlockProps {
  code: string;
  className?: string;
}

/**
 * Strict DOMPurify configuration for Mermaid SVG output:
 * - Restricts to SVG + SVG filter profiles plus safe text-formatting tags inside `<foreignObject>`
 *   so Mermaid HTML node/edge labels remain intact.
 * - Explicitly forbids executable, embedding, animation-scripting, and interactive form tags/attrs.
 */
export const MERMAID_DOMPURIFY_CONFIG: DOMPurifyConfig = {
  USE_PROFILES: { svg: true, svgFilters: true },
  ADD_TAGS: [
    "foreignObject",
    "div",
    "span",
    "p",
    "br",
    "b",
    "strong",
    "em",
    "i",
    "u",
    "s",
    "code",
    "pre",
    "small",
    "sub",
    "sup",
    "ul",
    "ol",
    "li",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
  ],
  ADD_ATTR: ["dominant-baseline", "xmlns", "class", "style", "dir"],
  FORBID_TAGS: [
    "script",
    "iframe",
    "object",
    "embed",
    "applet",
    "form",
    "input",
    "textarea",
    "select",
    "button",
    "meta",
    "base",
    "link",
    "animate",
    "set",
    "animateColor",
    "animateMotion",
    "animateTransform",
    "use",
    "audio",
    "video",
    "img",
  ],
  FORBID_ATTR: [
    "srcdoc",
    "formaction",
    "xlink:actuate",
    "autofocus",
    "onbegin",
    "onend",
    "onrepeat",
  ],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
};

/** Defense-in-depth DOMPurify sanitizer for rendered Mermaid SVG before injecting into the DOM. */
export function sanitizeMermaidSvg(rawSvg: string): string {
  if (!rawSvg) return "";
  const purifier =
    DOMPurify.isSupported
      ? DOMPurify
      : typeof window !== "undefined"
        ? DOMPurify(window)
        : null;
  if (!purifier || !purifier.isSupported) return "";
  return String(purifier.sanitize(rawSvg, MERMAID_DOMPURIFY_CONFIG));
}

const FRONTMATTER_RE = /^(\s*---\r?\n)([\s\S]*?)(\r?\n---(?=\r?\n|$))/;
const INIT_DIRECTIVE_RE = /%%\{\s*init\s*:[\s\S]*?\}%%/gi;

/**
 * Normalizes optional heavy Mermaid layout engines (`elk`, `elk.*`, `cose-bilkent`) declared in
 * YAML frontmatter or `%%{init: ...}%%` directives to the built-in `dagre` layout so diagrams
 * render cleanly without shipping multi-megabyte `elkjs`/`cytoscape` bundles.
 */
export function normalizeMermaidLayout(code: string): string {
  if (!code) return code;
  let normalized = code.replace(FRONTMATTER_RE, (_full, open: string, body: string, close: string) => {
    const rewritten = body
      .replace(
        /^(\s*(?:layout|layoutAlgorithm)\s*:\s*)(["']?)(?:elk(?:\.[a-z0-9_-]+)?|cose-bilkent)\2(\s*(?:#.*)?)$/gim,
        "$1$2dagre$2$3",
      )
      .replace(
        /^(\s*defaultRenderer\s*:\s*)(["']?)elk(?:\.[a-z0-9_-]+)?\2(\s*(?:#.*)?)$/gim,
        "$1$2dagre-wrapper$2$3",
      );
    return `${open}${rewritten}${close}`;
  });
  normalized = normalized.replace(INIT_DIRECTIVE_RE, (directive) =>
    directive
      .replace(
        /(["']?(?:layout|layoutAlgorithm)["']?\s*:\s*)(["'])(?:elk(?:\.[a-z0-9_-]+)?|cose-bilkent)\2/gi,
        "$1$2dagre$2",
      )
      .replace(
        /(["']?defaultRenderer["']?\s*:\s*)(["'])elk(?:\.[a-z0-9_-]+)?\2/gi,
        "$1$2dagre-wrapper$2",
      ),
  );
  return normalized;
}

// Module-level once-per-skin+theme init cache + promise queue so multiple Mermaid diagrams mounting
// simultaneously never race on Mermaid's global config or DOM render state.
let initializedThemeKey: string | null = null;
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();

function readAuroraCssVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const val = styles?.getPropertyValue(name)?.trim();
  return val || fallback;
}

function readMermaidThemeVariables(isDark: boolean) {
  const styles =
    typeof window !== "undefined" && typeof document !== "undefined"
      ? window.getComputedStyle(document.documentElement)
      : null;
  const accent = readAuroraCssVar(styles, "--aurora-accent", isDark ? "#70BCFF" : "#0066CC");
  const fg1 = readAuroraCssVar(styles, "--aurora-fg1", isDark ? "#F5F5F7" : "#1D1D1F");
  const fg2 = readAuroraCssVar(styles, "--aurora-fg2", isDark ? "#D1D1D6" : "#424245");
  const fg3 = readAuroraCssVar(styles, "--aurora-fg3", isDark ? "#A1A1A6" : "#6E6E73");
  const surfaceSolid = readAuroraCssVar(styles, "--aurora-surface-solid", isDark ? "#242426" : "#FFFFFF");
  const bg2 = readAuroraCssVar(styles, "--aurora-bg2", isDark ? "#2C2C2E" : "#F5F5F7");
  const bg = readAuroraCssVar(styles, "--aurora-bg", isDark ? "#1C1C1E" : "#FFFFFF");
  const accentBorder = readAuroraCssVar(styles, "--aurora-accent-border", accent);
  return {
    primaryColor: isDark ? surfaceSolid : bg2,
    primaryTextColor: fg1,
    primaryBorderColor: accent,
    lineColor: fg3,
    textColor: fg1,
    secondaryColor: bg2,
    secondaryTextColor: fg2,
    secondaryBorderColor: accentBorder,
    tertiaryColor: bg,
    tertiaryTextColor: fg2,
    mainBkg: surfaceSolid,
    nodeBorder: accent,
    clusterBkg: bg2,
    clusterBorder: accentBorder,
    edgeLabelBackground: surfaceSolid,
    fontFamily: "var(--font-sans)",
  };
}

function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const next = mermaidRenderQueue.then(task, task);
  mermaidRenderQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Reset module-level Mermaid initialization cache and render queue (for tests). */
export function resetMermaidRuntimeForTests(): void {
  initializedThemeKey = null;
  mermaidRenderQueue = Promise.resolve();
}

export function MermaidBlock({ code, className }: MermaidBlockProps) {
  const { theme, skin } = useTheme();
  const rawId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const diagramId = `mermaid_${rawId || "diagram"}`;

  const [svgHtml, setSvgHtml] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<"diagram" | "code">("diagram");
  const [copied, setCopied] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useMobileOverlay(isFullscreen, { bg: "#000000" });

  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let isCancelled = false;

    async function renderMermaid() {
      if (!code.trim()) {
        setSvgHtml("");
        setLoading(false);
        return;
      }

      setLoading(true);
      setError(null);

      try {
        const renderedSvg = await enqueueMermaidRender(async () => {
          if (isCancelled) return "";
          const mermaid = (await import("mermaid")).default;
          const isDark = theme === "dark";
          const themeKey = `${skin}:${isDark ? "dark" : "light"}`;

          if (initializedThemeKey !== themeKey) {
            mermaid.initialize({
              startOnLoad: false,
              securityLevel: "strict",
              layout: "dagre",
              theme: isDark ? "dark" : "default",
              themeVariables: readMermaidThemeVariables(isDark),
            });
            initializedThemeKey = themeKey;
          }

          // Clean any residual elements with this ID from earlier renders
          const existing = document.getElementById(diagramId);
          if (existing) existing.remove();

          const { svg } = await mermaid.render(diagramId, normalizeMermaidLayout(code.trim()));
          return svg;
        });

        if (!isCancelled && renderedSvg) {
          setSvgHtml(sanitizeMermaidSvg(renderedSvg));
          setLoading(false);
          setError(null);
        }
      } catch (err: unknown) {
        if (!isCancelled) {
          console.warn("[MermaidBlock] render failed:", err);
          const msg = err instanceof Error ? err.message : String(err || "Mermaid 语法解析失败");
          setError(msg);
          setLoading(false);
        }
      }
    }

    renderMermaid();

    return () => {
      isCancelled = true;
    };
  }, [code, theme, skin, diagramId]);

  const handleCopyCode = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      triggerHapticFeedback(12);
      setTimeout(() => setCopied(false), 2000);
    }).catch((err) => { logWebDiagIfUnexpected("MermaidBlock:handleCopyCode", err); });
  };

  const handleCopySvg = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!svgHtml) return;
    navigator.clipboard.writeText(svgHtml).then(() => {
      setCopied(true);
      triggerHapticFeedback(12);
      setTimeout(() => setCopied(false), 2000);
    }).catch((err) => { logWebDiagIfUnexpected("MermaidBlock:handleCopySvg", err); });
  };

  const handleZoomIn = () => setZoom((z) => Math.min(2.5, +(z + 0.2).toFixed(1)));
  const handleZoomOut = () => setZoom((z) => Math.max(0.5, +(z - 0.2).toFixed(1)));
  const handleResetZoom = () => setZoom(1);

  return (
    <>
      <div
        className={`not-prose my-3 rounded-2xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/90 shadow-md ${className || ""}`}
      >
        {/* Top Action Bar */}
        <div className="flex items-center justify-between flex-wrap gap-2 px-3.5 py-2 bg-[var(--aurora-chip)] border-b border-[var(--aurora-border)] text-xs text-[var(--aurora-fg3)] select-none">
          <div className="flex items-center gap-2">
            <span className="font-semibold flex items-center gap-1.5 text-[var(--aurora-accent)]">
              <span className={`w-2 h-2 rounded-full bg-[var(--aurora-accent)] ${loading ? "animate-pulse" : ""}`} />
              MERMAID 图表
            </span>

            {/* View Mode Toggle: Diagram vs Code */}
            <div className="flex items-center bg-[var(--aurora-surface-mute)] rounded-lg p-0.5 ml-1 border border-[var(--aurora-border)]">
              <button
                type="button"
                onClick={() => setViewMode("diagram")}
                className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
                  viewMode === "diagram"
                    ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-sm"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                }`}
              >
                图表
              </button>
              <button
                type="button"
                onClick={() => setViewMode("code")}
                className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
                  viewMode === "code"
                    ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-sm"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                }`}
              >
                源码
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {viewMode === "diagram" && !error && svgHtml && (
              <>
                <button
                  type="button"
                  onClick={handleZoomOut}
                  aria-label="缩小"
                  className="px-1.5 py-1 rounded-lg hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] transition-colors"
                >
                  <Icon name="minus" size={12} />
                </button>
                <button
                  type="button"
                  onClick={handleResetZoom}
                  aria-label="重置缩放"
                  className="px-1.5 py-0.5 text-[10px] font-mono rounded hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={handleZoomIn}
                  aria-label="放大"
                  className="px-1.5 py-1 rounded-lg hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] transition-colors"
                >
                  <Icon name="plus" size={12} />
                </button>
                <div className="w-px h-3 bg-[var(--aurora-border)] mx-1" />
                <button
                  type="button"
                  onClick={() => setIsFullscreen(true)}
                  aria-label="全屏沉浸查看"
                  className="px-2 py-1 rounded-lg hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] transition-colors flex items-center gap-1 text-[11px]"
                >
                  <Icon name="maximize" size={12} />
                  <span>全屏</span>
                </button>
                <button
                  type="button"
                  onClick={handleCopySvg}
                  aria-label="复制 SVG 代码"
                  className="px-2 py-1 rounded-lg hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] transition-colors flex items-center gap-1 text-[11px]"
                >
                  <Icon name={copied ? "check" : "copy"} size={12} />
                  <span>{copied ? "已复制" : "复制SVG"}</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={handleCopyCode}
              aria-label="复制 Mermaid 源代码"
              className="px-2 py-1 rounded-lg hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] transition-colors flex items-center gap-1 text-[11px]"
            >
              <Icon name={copied ? "check" : "copy"} size={12} />
              <span>{copied ? "已复制" : "复制代码"}</span>
            </button>
          </div>
        </div>

        {/* Content Body */}
        {viewMode === "code" || error ? (
          <div className="p-4 bg-[var(--aurora-code-surface)] font-mono text-xs overflow-x-auto text-[var(--aurora-fg2)]">
            {error && (
              <div className="mb-3 p-2.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] text-xs flex items-center gap-2">
                <Icon name="alert" size={14} className="shrink-0" />
                <span>图表语法未闭合或存在解析异常，已自动切换为源码模式展示：</span>
              </div>
            )}
            <pre className="m-0 leading-relaxed whitespace-pre font-mono">
              <code>{code.trim()}</code>
            </pre>
          </div>
        ) : (
          <div
            ref={containerRef}
            className="p-4 sm:p-6 flex items-center justify-center min-h-[160px] overflow-x-auto bg-[var(--aurora-surface-mute)] select-none transition-[background-color,opacity] duration-150"
          >
            {loading ? (
              <div className="flex flex-col items-center justify-center gap-2 text-xs text-[var(--aurora-fg3)] py-8">
                <div className="w-5 h-5 border-2 border-[var(--aurora-accent)] border-t-transparent rounded-full animate-spin" />
                <span>正在渲染 Mermaid 架构图...</span>
              </div>
            ) : (
              <div
                style={{
                  transform: `scale(${zoom})`,
                  transformOrigin: "center center",
                  transition: "transform 0.15s ease",
                }}
                className="mermaid-svg-container max-w-full flex justify-center [&>svg]:max-w-full [&>svg]:h-auto [&>svg]:drop-shadow-sm"
                dangerouslySetInnerHTML={{ __html: svgHtml }}
              />
            )}
          </div>
        )}
      </div>

      {/* Fullscreen Overlay Modal */}
      {isFullscreen && (
        <div
          className="memento-backdrop-scrim memento-fade-in fixed inset-0 z-50 flex flex-col bg-black/85 p-4 pb-[calc(1rem+var(--memento-tabbar-inset,0px))] sm:p-8"
          onClick={() => setIsFullscreen(false)}
        >
          <div
            className="flex items-center justify-between pb-4 border-b border-white/10 text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2">
              <span className="font-semibold text-white">Mermaid 沉浸图表全屏视窗</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleZoomOut}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs"
              >
                <Icon name="minus" size={14} />
              </button>
              <button
                type="button"
                onClick={handleResetZoom}
                className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-mono"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={handleZoomIn}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs"
              >
                <Icon name="plus" size={14} />
              </button>
              <button
                type="button"
                onClick={() => setIsFullscreen(false)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs ml-2"
                aria-label="关闭全屏"
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          </div>
          <div
            className="flex-1 overflow-auto flex items-center justify-center p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: "center center",
                transition: "transform 0.15s ease",
              }}
              className="[&>svg]:max-w-full [&>svg]:h-auto"
              dangerouslySetInnerHTML={{ __html: svgHtml }}
            />
          </div>
        </div>
      )}
    </>
  );
}
