"use client";

import ReactMarkdown, { type Components, type ExtraProps, type Options as MarkdownOptions } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Children, cloneElement, isValidElement, memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { MermaidBlock } from "./MermaidBlock";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { fmt, useI18n } from "@/lib/i18n";
import { ImagePreview } from "./ImagePreview";
import { useMediaSource } from "@/lib/media-source";
import {
  detectMediaType,
  getFilenameFromUrl,
  isLocalFilePath,
  resolveInternalAppLink,
  resolveMediaUrl,
  resolveRelativeLink,
  safeDecodePath,
} from "./media-utils";
import { stripTransientStatusPrefix } from "@/lib/text-utils";
export { stripTransientStatusPrefix };
import { useMediaInspector, useMediaInspectorActions } from "./MediaInspectorContext";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { checkForNewBuildNow } from "@/lib/build-update";
import { prepareMarkdownWithMath } from "@/lib/markdown-math";
import { createMathMarkerTransformer, renderKatexHtml, type KatexRenderModule } from "@/lib/rehype-katex-local";
import { INLINE_VIDEO_ATTRS, appendIosFirstFrameHash, applyInlineVideoAttributes } from "@/lib/video-compat";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

let videoPlayerChunkLoaded = false;
const videoPlayerChunkListeners = new Set<() => void>();

function subscribeVideoPlayerChunk(listener: () => void) {
  videoPlayerChunkListeners.add(listener);
  return () => {
    videoPlayerChunkListeners.delete(listener);
  };
}
const getVideoPlayerChunkLoaded = () => videoPlayerChunkLoaded;
const getServerVideoPlayerChunkLoaded = () => false;

const DynamicVideoPlayer = dynamic(
  () =>
    import("./VideoPlayer").then((m) => {
      videoPlayerChunkLoaded = true;
      for (const listener of videoPlayerChunkListeners) listener();
      videoPlayerChunkListeners.clear();
      return m.VideoPlayer;
    }),
  { ssr: false },
);

const AudioPlayer = dynamic(
  () => import("./AudioPlayer").then((m) => m.AudioPlayer),
  { ssr: false },
);

/**
 * Keeps the 2,300+ line VideoPlayer chunk out of MarkdownViewer's initial bundle while rendering
 * an immediate lightweight native <video> shell until the rich VideoPlayer chunk finishes loading.
 */
function LazyVideoPlayer({ src, title }: { src: string; title?: string }) {
  const loaded = useSyncExternalStore(
    subscribeVideoPlayerChunk,
    getVideoPlayerChunkLoaded,
    getServerVideoPlayerChunkLoaded,
  );
  const resolved = useMemo(() => resolveMediaUrl(src), [src]);
  const previewSrc = useMediaSource(loaded ? null : resolved.playUrl);

  return (
    <>
      <DynamicVideoPlayer src={src} title={title} />
      {!loaded && (
        <div className="my-4 rounded-2xl border border-[var(--aurora-border-strong)] bg-black/90 overflow-hidden">
          <video
            ref={applyInlineVideoAttributes}
            src={previewSrc ? appendIosFirstFrameHash(previewSrc) : undefined}
            aria-label={title}
            controls
            playsInline
            {...INLINE_VIDEO_ATTRS}
            preload="metadata"
            className="w-full max-h-[480px] object-contain"
          />
        </div>
      )}
    </>
  );
}

interface MarkdownViewerProps {
  content: string;
  className?: string;
  compactMedia?: boolean;
  compactText?: boolean;
  /** Inherit font-size from parent container instead of forcing 14px/13px. */
  inheritFontSize?: boolean;
  isStreaming?: boolean;
  /** The folder of the file this Markdown is from: its relative links and pictures are resolved against it. */
  baseDir?: string | null;
}

/** What a rendered child element looks like from outside: enough to read a code block's language and text. */
type ElementLike = { props?: { className?: string; children?: ReactNode } } | null | undefined;

function PreBlock({ children, ...props }: ComponentProps<"pre"> & ExtraProps) {
  const { t } = useI18n();
  const m = t.markdown;
  const [copied, setCopied] = useState(false);
  const [copiedApply, setCopiedApply] = useState(false);
  const [isWrap, setIsWrap] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  const codeElement = (Array.isArray(children) ? children[0] : children) as ElementLike;
  const langMatch = codeElement?.props?.className?.match(/language-([a-zA-Z0-9_-]+)/);
  const lang = (langMatch ? langMatch[1] : "").toLowerCase();

  const codeText = useMemo(() => {
    if (typeof codeElement?.props?.children === "string") {
      return codeElement.props.children;
    }
    if (Array.isArray(codeElement?.props?.children)) {
      return codeElement.props.children
        .map((c: ReactNode) => (typeof c === "string" ? c : (c as ElementLike)?.props?.children || ""))
        .join("");
    }
    return "";
  }, [codeElement]);

  const isMermaid = useMemo(() => {
    return (
      lang === "mermaid" ||
      (!lang && /^\s*(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|journey|gantt|pie|gitGraph)\b/m.test(codeText))
    );
  }, [lang, codeText]);

  const lineCount = useMemo(() => {
    if (!codeText) return 0;
    return codeText.trim().split("\n").length;
  }, [codeText]);

  const isDiff = useMemo(() => {
    return (
      lang === "diff" ||
      lang === "patch" ||
      codeText.startsWith("diff --git") ||
      (codeText.includes("--- ") && codeText.includes("+++ "))
    );
  }, [lang, codeText]);

  if (isMermaid && codeText.trim()) {
    return <MermaidBlock code={codeText} />;
  }

  const handleCopy = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const text = codeText || (preRef.current ? preRef.current.innerText || "" : "");
    if (text) {
      navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        triggerHapticFeedback(12);
        setTimeout(() => setCopied(false), 2000);
      }).catch((err) => { logWebDiagIfUnexpected("MarkdownViewer:handleCopy", err); });
    }
  };

  const handleCopyApply = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const text = codeText || (preRef.current ? preRef.current.innerText || "" : "");
    if (!text) return;
    const cmd = `git apply << 'EOF'\n${text.trim()}\nEOF`;
    navigator.clipboard.writeText(cmd).then(() => {
      setCopiedApply(true);
      triggerHapticFeedback(12);
      setTimeout(() => setCopiedApply(false), 2000);
    }).catch((err) => { logWebDiagIfUnexpected("MarkdownViewer:handleCopyApply", err); });
  };

  return (
    <div className="not-prose relative group/code my-3 rounded-xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/90 shadow-md">
      <div className="flex items-center justify-between flex-wrap gap-1.5 px-3.5 py-1.5 bg-[var(--aurora-chip)] border-b border-[var(--aurora-border)] text-[11px] text-[var(--aurora-fg3)] font-mono select-none">
        <div className="flex items-center gap-2">
          {isDiff ? (
            <span className="font-semibold text-emerald-500 flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              DIFF / PATCH
            </span>
          ) : (
            <span className="font-semibold">{lang ? lang.toUpperCase() : "CODE"}</span>
          )}
          {lineCount > 1 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg4)]">
              {fmt(m.lines, { count: lineCount })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {isDiff && (
            <button
              type="button"
              onClick={handleCopyApply}
              aria-label={m.copyGitApplyAria}
              className="memento-touch-target inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium text-emerald-500 hover:text-emerald-400 hover:bg-emerald-500/10 border border-emerald-500/20 transition-colors cursor-pointer"
            >
              <Icon name={copiedApply ? "check" : "zap"} size={11} />
              <span>{copiedApply ? m.copiedCommand : m.copyGitApply}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setIsWrap((w) => !w)}
            aria-label={isWrap ? m.switchToSingleLine : m.switchToWrap}
            className="memento-touch-target inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)] hover:bg-[var(--aurora-surface-mute)] transition-colors cursor-pointer"
          >
            <Icon name={isWrap ? "layers" : "arrow_right"} size={11} />
            <span>{isWrap ? m.wrap : m.singleLine}</span>
          </button>
          <button
            type="button"
            onClick={handleCopy}
            aria-label={m.copyCodeAria}
            className="memento-touch-target inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-mute)] transition-colors cursor-pointer"
          >
            <Icon name={copied ? "check" : "copy"} size={11} />
            <span>{copied ? m.copied : m.copy}</span>
          </button>
        </div>
      </div>
      <pre
        ref={preRef}
        className={`p-3.5 text-[13px] font-mono leading-relaxed select-text ${
          isWrap ? "whitespace-pre-wrap break-all overflow-x-hidden" : "overflow-x-auto whitespace-pre"
        }`}
        {...props}
      >
        {children}
      </pre>
    </div>
  );
}

function StatusStepItem({ icon, text }: { icon: string; text: string }) {
  let iconName: IconName = "info";
  let fgColor = "var(--aurora-fg2)";
  let bgColor = "var(--aurora-chip)";
  let borderColor = "var(--aurora-border)";
  let iconColor = "var(--aurora-fg3)";
  let pulse = false;

  if (icon === "⚡") {
    iconName = "zap";
    fgColor = "var(--aurora-warn)";
    bgColor = "var(--aurora-warn-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-warn) 30%, transparent)";
    iconColor = "var(--aurora-warn)";
  } else if (icon === "⏳") {
    iconName = "clock";
    fgColor = "var(--aurora-info)";
    bgColor = "var(--aurora-info-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-info) 30%, transparent)";
    iconColor = "var(--aurora-info)";
    pulse = true;
  } else if (icon === "✅") {
    iconName = "check";
    fgColor = "var(--aurora-success)";
    bgColor = "var(--aurora-success-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-success) 30%, transparent)";
    iconColor = "var(--aurora-success)";
  } else if (icon.startsWith("⏹") || icon === "🈳") {
    iconName = "stop";
    fgColor = "var(--aurora-fg2)";
    bgColor = "var(--aurora-chip)";
    borderColor = "var(--aurora-border-strong)";
    iconColor = "var(--aurora-fg3)";
  } else if (icon === "❌") {
    iconName = "alert";
    fgColor = "var(--aurora-danger)";
    bgColor = "var(--aurora-danger-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-danger) 30%, transparent)";
    iconColor = "var(--aurora-danger)";
  }

  return (
    <div className="not-prose my-1.5 flex items-center">
      <div
        className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md border text-xs font-mono max-w-full shadow-xs select-none"
        style={{
          color: fgColor,
          background: bgColor,
          borderColor,
        }}
      >
        <span className={`shrink-0 inline-flex items-center ${pulse ? "animate-pulse" : ""}`} style={{ color: iconColor }}>
          <Icon name={iconName} size={13} />
        </span>
        <span className="truncate max-w-[620px] font-medium leading-relaxed">{text}</span>
      </div>
    </div>
  );
}

type HastLike = { type?: string; tagName?: string; properties?: { href?: unknown }; children?: HastLike[] };

/** Media links that render as block players/cards (`a` renderer below); a <p> can't hold their <div>s */
const BLOCK_LINK_MEDIA = new Set(["video", "audio", "subtitle"]);

/**
 * Whether a paragraph holds something the renderers turn into a block (every image: preview, video or
 * audio player; a video/audio/subtitle link). Such a paragraph is rendered as a <div>: a <div> inside a
 * <p> is invalid HTML, the browser closes the <p> early and React reports a hydration mismatch.
 */
function paragraphHasBlockMedia(node: HastLike | undefined): boolean {
  for (const child of node?.children ?? []) {
    if (child.type !== "element") continue;
    if (child.tagName === "img") return true;
    if (child.tagName === "a" && BLOCK_LINK_MEDIA.has(detectMediaType(String(child.properties?.href ?? "")))) return true;
    if (paragraphHasBlockMedia(child)) return true;
  }
  return false;
}

function extractPlainText(children: unknown): string {
  if (children == null) return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(extractPlainText).join("");
  const inner = typeof children === "object" ? (children as ElementLike)?.props?.children : undefined;
  if (inner) {
    return extractPlainText(inner);
  }
  return "";
}

// stripTransientStatusPrefix extracted to @/lib/text-utils (re-exported above)

function normalizePlainMarkdownProse(text: string): string {
  // 0. 去除代码块/公式外的 Markdown 加粗符号 **（保留代码块与公式内部语法与标点）
  let out = text.replace(/\*\*([^\n*]+?)\*\*/g, "$1");

  // 1. 规范化 Unicode 圆点列表符 (• 或 · 或 ⁃ 或 ‣) 为标准 Markdown 列表符 (- )，保留已有行首缩进深度
  out = out.replace(/(^|\n)([ \t]*)[•·⁃‣][ \t]+/g, "$1$2- ");

  // 2. 保持 1) 2) 3) 序号为标准统一列表项，严禁随意将序号转为 ### 标题导致字号忽大忽小
  // （移除历史遗留的将 2~40 字编号行强转为 ### 标题的错误逻辑）

  // 3. 剥离执行步骤行前误加的 blockquote 引用符 "> "，保留已有缩进
  out = out.replace(/(^|\n)([ \t]*)>[ \t]*(?=(?:⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*\[)/gu, "$1$2");

  // 4. 将被连在同一行或紧邻的执行步骤/思考进度标记切分为独立段落（强制独立换行）
  // 例如 "⚡ [Action] ⏳ [Thinking...]" -> 强制拆成独立段落，彻底消除横向粘连
  out = out.replace(
    /((?:⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*\[[^\]]+\]|\[(?:Checking|Verifying|Deploying|Building|Starting|Testing)[^\]]*\])/gu,
    "\n\n$1\n\n"
  );

  // 5. 消除连续换行中的残留多余空格，并规范化为双换行段落分隔
  out = out.replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n");

  // 6. 防止分割线 (--- 或 ===) 与前一行普通正文紧贴，导致被 CommonMark 误解析为巨大的 Setext 二级/一级大标题 (<h2>/<h1>)
  out = out.replace(/([^\n])\n(-{3,}|={3,})\s*(?:\n|$)/g, "$1\n\n$2\n\n");

  // 7. 执行进度与保活心跳去重：消除连续刷屏的重复心跳（如重复的 "⏳ [后台任务 ... 执行中]"）
  const lines = out.split("\n");
  const filteredLines: string[] = [];
  let lastHeartbeatTask = "";

  for (const line of lines) {
    const trimmed = line.trim();
    // 匹配类似: ⏳ [后台任务 task-30627 执行中，请稍候...] 或 ⏳ [模型思考推理中（已用时 25s），请稍候...]
    const hbMatch = trimmed.match(/^⏳\s*\[(?:后台任务\s+(\S+)\s+(?:执行中|持续执行|启动)|模型思考推理中)/u);
    if (hbMatch) {
      const taskKey = hbMatch[1] || "thinking";
      if (taskKey === lastHeartbeatTask) {
        // 连续出现相同任务/思考的心跳提示，只保留最新的一条，杜绝横向或纵向刷屏
        filteredLines[filteredLines.length - 1] = line;
        continue;
      }
      lastHeartbeatTask = taskKey;
    } else if (trimmed) {
      lastHeartbeatTask = "";
    }
    filteredLines.push(line);
  }

  return filteredLines.join("\n");
}

function normalizeMarkdownContent(content: string, isStreaming = false): { content: string; hasMath: boolean } {
  if (!content) return { content: "", hasMath: false };
  // 保护主线程：若单篇文本超过 80,000 字符（~2000行），跳过昂贵的多次正则全量扫描，防止正则回溯锁死 JS 主线程；
  // 线性 O(n) 公式识别在 1,000,000 字符内保持可用，确保长篇数学/科研文档中的 LaTeX 公式也能正常排版。
  if (content.length > 80_000) {
    if (content.length > 1_000_000) return { content, hasMath: false };
    return prepareMarkdownWithMath(content, (s) => s, { isStreaming });
  }

  // 先过滤首部堆积的瞬态心跳或执行日志
  const sanitized = stripTransientStatusPrefix(content);
  return prepareMarkdownWithMath(sanitized, normalizePlainMarkdownProse, { isStreaming });
}

/**
 * Small isolated status badge subscribed to activeMedia/isOpen so opening or switching media
 * in the workbench never forces MarkdownViewer (or all 40+ messages) to re-parse Markdown.
 */
function InspectorStatusBadge({
  cleanHref,
  label,
  activeText,
  idleText,
  idleClassName,
}: {
  cleanHref: string;
  label: string;
  activeText: string;
  idleText: string;
  idleClassName?: string;
}) {
  const inspector = useMediaInspector();
  const isCurrentlyInspected = Boolean(
    inspector?.isOpen &&
      inspector?.activeMedia &&
      (safeDecodePath(inspector.activeMedia.url) === cleanHref ||
        inspector.activeMedia.title === label ||
        getFilenameFromUrl(inspector.activeMedia.url) === getFilenameFromUrl(cleanHref))
  );
  if (isCurrentlyInspected) {
    return (
      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 font-medium shrink-0">
        {activeText}
      </span>
    );
  }
  return (
    <span className={idleClassName || "text-[11px] text-[var(--aurora-accent)] font-semibold shrink-0 flex items-center gap-0.5 whitespace-nowrap"}>
      {idleText}
    </span>
  );
}

function VideoInspectorCard({
  href,
  cleanHref,
  label,
  activeBadgeText,
  idleActionText,
  onOpen,
}: {
  href: string;
  cleanHref: string;
  label: string;
  activeBadgeText: string;
  idleActionText: string;
  onOpen: (url: string, label: string) => void;
}) {
  const { t } = useI18n();
  const inspector = useMediaInspector();
  const isCurrentlyInspected = Boolean(
    inspector?.isOpen &&
      inspector?.activeMedia &&
      (safeDecodePath(inspector.activeMedia.url) === cleanHref ||
        getFilenameFromUrl(inspector.activeMedia.url) === getFilenameFromUrl(cleanHref))
  );
  return (
    <div className="not-prose my-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-xs text-[var(--aurora-fg1)] transition-colors hover:border-[var(--aurora-accent)]">
      <Icon name="film" size={14} className="text-[var(--aurora-accent)] shrink-0" />
      <span className="font-medium truncate max-w-[240px]">{label}</span>
      {isCurrentlyInspected && (
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 font-medium">
          {activeBadgeText}
        </span>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpen(href, label);
        }}
        className="memento-touch-target ml-1 text-[var(--aurora-accent)] hover:underline font-semibold cursor-pointer whitespace-nowrap"
      >
        {isCurrentlyInspected ? t.markdown.focusViewport : idleActionText}
      </button>
    </div>
  );
}

// rehype-raw (an HTML parser) and rehype-highlight (37 grammars) are two thirds of the markdown
// stack, so they load once the first markdown needing them is on screen rather than with every page's first JS.
// Both plugins return stateless transformers; caching the compiled transformer avoids calling
// createLowlight(common) (37x registerLanguage) on every single message render (40 messages = 1480 registrations).
type PluginList = NonNullable<MarkdownOptions["rehypePlugins"]>;
type RemarkPluginList = NonNullable<MarkdownOptions["remarkPlugins"]>;
type SanitizeSchema = import("rehype-sanitize").Options;
type RehypeExtras = {
  raw: () => ReturnType<typeof import("rehype-raw").default>;
  sanitize: () => ReturnType<typeof import("rehype-sanitize").default>;
  highlight: () => ReturnType<typeof import("rehype-highlight").default>;
  pluginsRaw: PluginList;
  pluginsHighlight: PluginList;
  pluginsBoth: PluginList;
};

const FORBIDDEN_MARKDOWN_TAGS = new Set([
  "iframe",
  "script",
  "object",
  "embed",
  "applet",
  "style",
  "form",
  "input",
  "textarea",
  "select",
  "button",
  "meta",
  "base",
  "link",
  "svg",
  "math",
  "noscript",
  "template",
  "frame",
  "frameset",
  "audio",
  "video",
  "canvas",
]);

const STRIP_MARKDOWN_TAGS = [
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "svg",
  "form",
  "textarea",
  "select",
  "button",
  "meta",
  "base",
  "link",
  "noscript",
  "template",
];

const EXTRA_SAFE_MARKDOWN_TAGS = ["mark", "abbr", "u"];
const FORBIDDEN_GLOBAL_ATTRS = new Set(["action", "encType", "method", "srcDoc", "srcdoc", "formAction", "formaction", "style"]);
const UNSAFE_URI_PROTOCOL_RE = /^\s*(?:javascript|vbscript|data):/i;
const UNSAFE_MEDIA_PROTOCOL_RE = /^\s*(?:javascript|vbscript|data\s*:\s*(?:text\/html|image\/svg\+xml))/i;

/**
 * Builds a strict rehype-sanitize schema for rendered Markdown:
 * - Blocks all active/form/embed/SVG elements, event handlers, srcdoc, and dangerous URI schemes.
 * - Preserves normal Markdown/GFM typography (<details>, <summary>, <sup>, <sub>, <kbd>, <table>, <mark>),
 *   code language/highlight classes, and remark-math classes before math.katex & rehype-highlight execute.
 */
export function buildMarkdownSanitizeSchema(base: SanitizeSchema): SanitizeSchema {
  const baseTags = (base.tagNames ?? []).filter((tag) => !FORBIDDEN_MARKDOWN_TAGS.has(tag));
  const tagNames = Array.from(new Set([...baseTags, ...EXTRA_SAFE_MARKDOWN_TAGS]));

  const nextAttributes: NonNullable<SanitizeSchema["attributes"]> = {};
  for (const [key, value] of Object.entries(base.attributes ?? {})) {
    if (key === "input" || FORBIDDEN_MARKDOWN_TAGS.has(key)) continue;
    if (key === "*") {
      nextAttributes[key] = (value ?? []).filter((entry) => {
        const attrName = Array.isArray(entry) ? entry[0] : entry;
        if (typeof attrName !== "string") return false;
        if (FORBIDDEN_GLOBAL_ATTRS.has(attrName) || /^on/i.test(attrName)) return false;
        return true;
      });
    } else {
      nextAttributes[key] = [...(value ?? [])];
    }
  }

  nextAttributes.code = [
    ["className", /^(?:language-[\w-]+|hljs(?:-[\w-]+)?|math-inline|math-display)$/],
  ];
  nextAttributes.span = [
    ...(nextAttributes.span ?? []),
    ["className", /^(?:math-inline|math-display|language-math|hljs(?:-[\w-]+)?)$/],
  ];
  nextAttributes.div = [
    ...(nextAttributes.div ?? []),
    ["className", /^(?:math-inline|math-display|language-math|hljs(?:-[\w-]+)?)$/],
  ];

  const nextRequired: NonNullable<SanitizeSchema["required"]> = {};
  for (const [key, value] of Object.entries(base.required ?? {})) {
    if (key === "input" || FORBIDDEN_MARKDOWN_TAGS.has(key)) continue;
    nextRequired[key] = { ...value };
  }

  return {
    ...base,
    tagNames,
    strip: STRIP_MARKDOWN_TAGS,
    attributes: nextAttributes,
    required: nextRequired,
    protocols: {
      cite: ["http", "https"],
      href: ["http", "https", "mailto"],
      longDesc: ["http", "https"],
      src: ["http", "https"],
    },
  };
}

type MathPlugins = {
  remarkMath: typeof import("remark-math").default;
  katex: () => ReturnType<typeof createMathMarkerTransformer>;
  renderMath: (tex: string, displayMode: boolean) => string;
  remarkPlugins: RemarkPluginList;
};
const REMARK_PLUGINS: RemarkPluginList = [remarkGfm];
const EMPTY_REHYPE_PLUGINS: PluginList = [];
const INLINE_HTML_RE = /<[a-zA-Z!/]/;

let rehypeExtras: RehypeExtras | null = null;
let rehypeExtrasLoading: Promise<RehypeExtras> | null = null;
let mathPlugins: MathPlugins | null = null;
let mathPluginsLoading: Promise<MathPlugins> | null = null;

const loadOptionalStyle = (loader: () => Promise<unknown>): Promise<unknown> =>
  typeof window === "undefined" ? Promise.resolve() : loader().catch(() => undefined);

export function loadRehypeExtras(): Promise<RehypeExtras> {
  rehypeExtrasLoading ??= Promise.all([
    import("rehype-raw"),
    import("rehype-sanitize"),
    import("rehype-highlight"),
    loadOptionalStyle(() => import("highlight.js/styles/github-dark.min.css")),
  ]).then(
    ([rawMod, sanitizeMod, highlightMod]) => {
      const rawTransformer = rawMod.default();
      const sanitizeTransformer = sanitizeMod.default(buildMarkdownSanitizeSchema(sanitizeMod.defaultSchema));
      const highlightTransformer = highlightMod.default();
      const raw = () => rawTransformer;
      const sanitize = () => sanitizeTransformer;
      const highlight = () => highlightTransformer;
      rehypeExtras = {
        raw,
        sanitize,
        highlight,
        pluginsRaw: [raw, sanitize],
        pluginsHighlight: [highlight],
        pluginsBoth: [raw, sanitize, highlight],
      };
      return rehypeExtras;
    },
    (err) => {
      rehypeExtrasLoading = null; // a chunk lost to a deploy loads again on the next mount
      throw err;
    }
  );
  return rehypeExtrasLoading;
}

const KATEX_MACROS: Record<string, string> = {
  "\\mathbbm": "\\mathbb{#1}",
  "\\argmax": "\\operatorname*{arg\\,max}",
  "\\argmin": "\\operatorname*{arg\\,min}",
};

export function loadMathPlugins(): Promise<MathPlugins> {
  mathPluginsLoading ??= Promise.all([
    import("remark-math"),
    import("katex"),
    loadOptionalStyle(() => import("katex/dist/katex.min.css")),
    // `mhchem` patches the same `apps/web/node_modules/katex` singleton imported above;
    // isolate failure so a chemistry extension issue can never break core LaTeX math.
    import("katex/contrib/mhchem").catch(() => undefined),
  ]).then(
    ([remarkMathMod, katexMod]) => {
      const katexLib: KatexRenderModule = katexMod.default;
      const markerTransformer = createMathMarkerTransformer();
      const katex = () => markerTransformer;
      const renderMath = (tex: string, displayMode: boolean) =>
        renderKatexHtml(katexLib, tex, displayMode, KATEX_MACROS);
      mathPlugins = {
        remarkMath: remarkMathMod.default,
        katex,
        renderMath,
        remarkPlugins: [remarkGfm, remarkMathMod.default],
      };
      return mathPlugins;
    },
    (err) => {
      mathPluginsLoading = null; // a chunk lost to a deploy loads again on the next mount
      throw err;
    }
  );
  return mathPluginsLoading;
}

function useRehypeExtras(needed: boolean): RehypeExtras | null {
  const [extras, setExtras] = useState(rehypeExtras);
  useEffect(() => {
    if (!needed || extras) return;
    let alive = true;
    loadRehypeExtras().then(
      (x) => alive && setExtras(x),
      () => {
        // Stale open windows can hit 404 on old lazy chunks after a web rollout; self-heal via /build-id.
        void checkForNewBuildNow();
      }
    );
    return () => {
      alive = false;
    };
  }, [needed, extras]);
  return needed ? (extras ?? rehypeExtras) : null;
}

function useMathPlugins(needed: boolean): MathPlugins | null {
  const [loaded, setLoaded] = useState(mathPlugins);
  useEffect(() => {
    if (!needed || loaded) return;
    let alive = true;
    loadMathPlugins().then(
      (m) => alive && setLoaded(m),
      (err) => {
        console.warn("[MarkdownViewer] failed to load LaTeX math plugins:", err);
        void checkForNewBuildNow();
      }
    );
    return () => {
      alive = false;
    };
  }, [needed, loaded]);
  return needed ? (loaded ?? mathPlugins) : null;
}

/**
 * Split streaming Markdown into top-level closed blocks so previously finished paragraphs,
 * code fences, and display math blocks stay memoized while only the trailing live block re-parses.
 */
export function splitMarkdownBlocksForStreaming(md: string): string[] {
  if (!md || md.length < 400 || !md.includes("\n\n")) return [md];
  // Link reference definitions (`[id]: url`) span blocks — keep document whole when present
  if (/^[ \t]{0,3}\[[^\]]+\]:[ \t]/m.test(md)) return [md];

  const lines = md.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  let inMath = false;
  let detailsDepth = 0;

  const flush = () => {
    while (current.length > 0 && current[current.length - 1]!.trim() === "") current.pop();
    if (current.length > 0) {
      blocks.push(current.join("\n"));
      current = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!inMath) {
      const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const char = marker[0] as "`" | "~";
        if (!fence) {
          fence = { char, len: marker.length };
        } else if (fence.char === char && marker.length >= fence.len && trimmed === marker) {
          fence = null;
        }
      }
    }

    if (!fence) {
      if (trimmed === "$$") {
        inMath = !inMath;
      }
      if (!inMath) {
        if (/<details\b/i.test(line)) detailsDepth += 1;
        if (/<\/details>/i.test(line)) detailsDepth = Math.max(0, detailsDepth - 1);
      }
    }

    if (trimmed === "" && !fence && !inMath && detailsDepth === 0) {
      // Peek at next non-empty line to avoid splitting Setext headings, footnote defs, or indented continuations
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") nextIdx++;
      const nextLine = nextIdx < lines.length ? lines[nextIdx]! : "";
      const unsafeSplit =
        /^[ \t]{0,3}(?:=+|-+)\s*$/.test(nextLine) ||
        /^[ \t]{4,}\S/.test(nextLine) ||
        /^\[\^/.test(nextLine.trim());
      if (!unsafeSplit && current.length > 0) {
        flush();
        i = nextIdx - 1;
        continue;
      }
    }

    current.push(line);
  }
  flush();
  return blocks.length > 1 ? blocks : [md];
}

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  block,
  remarkPlugins,
  rehypePlugins,
  skipHtml,
  components,
}: {
  block: string;
  remarkPlugins: RemarkPluginList;
  rehypePlugins: PluginList;
  skipHtml: boolean;
  components: Components;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      skipHtml={skipHtml}
      components={components}
    >
      {block}
    </ReactMarkdown>
  );
});

const MarkdownViewerInner = memo(function MarkdownViewerInner({
  content,
  className = "",
  compactMedia = false,
  compactText = false,
  inheritFontSize = false,
  isStreaming = false,
  baseDir = null,
}: MarkdownViewerProps) {
  const { t } = useI18n();
  const m = t.markdown;
  const inspectorActions = useMediaInspectorActions();
  // Per-render deduplication tracker for inline videos (cleared on every render)
  const renderedVideosRef = useRef<Set<string>>(new Set());
  // Written during render on purpose: the link renderers below read it in the same pass to show each video once
  // eslint-disable-next-line react-hooks/refs
  renderedVideosRef.current.clear();

  // 流式渲染节流：在 SSE 高频传输时将 DOM 重构频率约束在 50ms 一次，大幅降低主线程 CPU 开销
  const [throttledContent, setThrottledContent] = useState<string>(content);
  const pendingContentRef = useRef<string>(content);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    pendingContentRef.current = content;
    if (!isStreaming) {
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      return;
    }

    if (!throttleTimerRef.current) {
      throttleTimerRef.current = setTimeout(() => {
        throttleTimerRef.current = null;
        setThrottledContent(pendingContentRef.current);
      }, 50);
    }
  }, [content, isStreaming]);

  useEffect(() => {
    return () => {
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
      }
    };
  }, []);

  const activeContent = isStreaming ? throttledContent : content;
  const { content: formattedContent, hasMath } = useMemo(
    () => normalizeMarkdownContent(activeContent, isStreaming),
    [activeContent, isStreaming]
  );

  const baseProse = compactText ? "prose-compact" : "prose";
  const shouldHighlight = !isStreaming && content.length <= 60_000;
  const hasInlineHtml = useMemo(() => INLINE_HTML_RE.test(formattedContent), [formattedContent]);
  const hasCodeFence = useMemo(
    () => formattedContent.includes("```") || formattedContent.includes("~~~"),
    [formattedContent]
  );
  const needsRaw = hasInlineHtml;
  const needsMath = hasMath;
  const needsHighlight = shouldHighlight && hasCodeFence;
  const needsExtras = needsRaw || needsHighlight;

  const extras = useRehypeExtras(needsExtras);
  const math = useMathPlugins(needsMath);
  const remarkPlugins = needsMath && math ? math.remarkPlugins : REMARK_PLUGINS;
  const rehypePlugins = useMemo<PluginList>(() => {
    // Order matters: raw parses HTML first, sanitize immediately scrubs the parsed HAST before
    // math.katex marks formulas and rehype-highlight emits hljs classes.
    if (!needsMath || !math) {
      if (!extras) return EMPTY_REHYPE_PLUGINS;
      if (needsRaw && needsHighlight) return extras.pluginsBoth;
      if (needsRaw) return extras.pluginsRaw;
      if (needsHighlight) return extras.pluginsHighlight;
      return EMPTY_REHYPE_PLUGINS;
    }
    const list: PluginList = [];
    if (needsRaw && extras) list.push(extras.raw, extras.sanitize);
    list.push(math.katex);
    if (needsHighlight && extras) list.push(extras.highlight);
    return list;
  }, [needsRaw, needsMath, needsHighlight, extras, math]);

  const components = useMemo<Components>(
    () => ({
          pre: PreBlock,
          table: ({ node, children, className: tableClassName, ...props }) => (
            <div
              className="prose-table-wrap my-3 w-full max-w-full overflow-x-auto rounded-xl border"
              style={{ borderColor: "var(--aurora-border)" }}
            >
              <table className={tableClassName} {...props}>
                {children}
              </table>
            </div>
          ),
          img: ({ src: rawSrc, alt }) => {
            if (rawSrc && UNSAFE_MEDIA_PROTOCOL_RE.test(String(rawSrc))) return null;
            const src = rawSrc ? resolveRelativeLink(String(rawSrc), baseDir) : null;
            if (!src || UNSAFE_MEDIA_PROTOCOL_RE.test(src)) return null;
            const type = detectMediaType(src);
            if (type === "video") {
              const cleanHref = safeDecodePath(src);
              const isDuplicate = renderedVideosRef.current.has(cleanHref);
              renderedVideosRef.current.add(cleanHref);
              if (inspectorActions || compactMedia || isDuplicate) {
                const label = alt || getFilenameFromUrl(src);
                return (
                  <VideoInspectorCard
                    href={src}
                    cleanHref={cleanHref}
                    label={label}
                    activeBadgeText={m.shownInRightViewport}
                    idleActionText={m.playInRightViewport}
                    onOpen={(u, l) => inspectorActions?.openMediaByUrl(u, l)}
                  />
                );
              }
              return <LazyVideoPlayer src={src} title={alt} />;
            }
            if (type === "audio") {
              return <AudioPlayer src={src} title={alt} />;
            }
            return <ImagePreview src={src} alt={alt} className={compactText ? "my-1.5" : "my-2.5"} />;
          },
          a: ({ node, children, href: rawHref, ...props }) => {
            // A relative link with nothing to resolve it against opens no file: plain text, not a link
            // that would open the site's 404 (or the system browser)
            if (rawHref && UNSAFE_URI_PROTOCOL_RE.test(String(rawHref))) return <span {...props}>{children}</span>;
            const href = rawHref ? resolveRelativeLink(String(rawHref), baseDir) : null;
            if (!href || UNSAFE_URI_PROTOCOL_RE.test(href)) return <span {...props}>{children}</span>;
            const type = detectMediaType(href);

            // If the link directly points to video/audio/pdf media, render an inline preview
            if (type === "video") {
              const label = typeof children === "string" ? children : getFilenameFromUrl(href);
              const cleanHref = safeDecodePath(href);
              const isDuplicate = renderedVideosRef.current.has(cleanHref);
              renderedVideosRef.current.add(cleanHref);

              // 仅在桌面端大屏三栏模式下（width >= 1024 且 inspector 处于常驻分栏环境）统一收敛为徽章；
              // 在移动端（如 iOS/Android）因无侧边分栏，在消息气泡中直接呈现内嵌播放器，让用户在手机上即刻看到并播放视频
              const isDesktopDocked = typeof window !== "undefined" && window.innerWidth >= 1024;
              if ((isDesktopDocked && inspectorActions) || compactMedia || isDuplicate) {
                return (
                  <VideoInspectorCard
                    href={href}
                    cleanHref={cleanHref}
                    label={label}
                    activeBadgeText={m.shownInViewport}
                    idleActionText={isDesktopDocked ? m.playInRightViewport : m.openInViewport}
                    onOpen={(u, l) => inspectorActions?.openMediaByUrl(u, l)}
                  />
                );
              }

              return (
                <div className="not-prose my-3">
                  <LazyVideoPlayer src={href} title={label} />
                </div>
              );
            }
            if (type === "audio") {
              const label = typeof children === "string" ? children : getFilenameFromUrl(href);
              return (
                <div className="not-prose my-2">
                  <AudioPlayer src={href} title={label} />
                </div>
              );
            }
            if (
              type === "presentation" ||
              type === "spreadsheet" ||
              type === "document" ||
              type === "pdf"
            ) {
              const label = typeof children === "string" ? children : getFilenameFromUrl(href);
              const cleanHref = safeDecodePath(href);
              const docIconName =
                type === "presentation"
                  ? "layers"
                  : type === "spreadsheet"
                  ? "grid"
                  : type === "pdf"
                  ? "book"
                  : "file_text";
              const typeDesc =
                type === "presentation"
                  ? m.docPresentation
                  : type === "spreadsheet"
                  ? m.docSpreadsheet
                  : type === "pdf"
                  ? m.docPdf
                  : m.docOffice;

              if (!inspectorActions) {
                const isLocal = isLocalFilePath(href);
                const resolvedHref = isLocal ? resolveMediaUrl(href).downloadUrl : href;
                return (
                  <a
                    href={resolvedHref}
                    target={isLocal ? undefined : "_blank"}
                    download={isLocal ? getFilenameFromUrl(href) || true : undefined}
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
                    {...props}
                  >
                    <Icon name={docIconName} size={13} className="shrink-0" />
                    <span>{label} ↗</span>
                  </a>
                );
              }

              return (
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    inspectorActions.openMediaByUrl(href, label);
                  }}
                  aria-label={`${m.viewInWorkbench.replace(" ↗", "")} ${typeDesc}: ${label}`}
                  className="not-prose my-2 inline-flex items-center gap-2.5 px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-xs text-[var(--aurora-fg1)] transition-[border-color,box-shadow,transform] hover:border-[var(--aurora-accent)] hover:shadow-md active:scale-[0.98] cursor-pointer select-none group/doc max-w-full text-left"
                >
                  <Icon name={docIconName} size={15} className="text-[var(--aurora-accent)] shrink-0" />
                  <span className="font-semibold truncate max-w-[200px] sm:max-w-[280px] text-[var(--aurora-fg1)] group-hover/doc:text-[var(--aurora-accent)] transition-colors">
                    {label}
                  </span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] uppercase shrink-0">
                    {href.split(".").pop() || type}
                  </span>
                  <InspectorStatusBadge
                    cleanHref={cleanHref}
                    label={label}
                    activeText={m.openedInWorkbench}
                    idleText={m.viewInWorkbench}
                  />
                </button>
              );
            }
            if (type === "subtitle") {
              const label = typeof children === "string" ? children : getFilenameFromUrl(href);
              return (
                <div className="not-prose my-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 text-xs text-[var(--aurora-fg2)]">
                  <span className="font-bold text-indigo-400">CC</span>
                  <span className="font-mono text-[11px] truncate max-w-[200px]">{label}</span>
                  <span className="text-[10px] px-1 py-0.5 rounded bg-indigo-500/15 text-indigo-400">{m.syncSubtitle}</span>
                </div>
              );
            }
            if (type === "markdown") {
              const label = typeof children === "string" ? children : getFilenameFromUrl(href);
              const cleanHref = safeDecodePath(href);

              if (!inspectorActions) {
                return (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
                    {...props}
                  >
                    <Icon name="file_text" size={13} className="shrink-0" />
                    <span>{label} ↗</span>
                  </a>
                );
              }

              return (
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    inspectorActions.openMediaByUrl(href, label);
                  }}
                  aria-label={`${m.previewInWorkbench.replace(" ↗", "")}: ${label}`}
                  className="not-prose my-2 inline-flex items-center gap-2.5 px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-xs text-[var(--aurora-fg1)] transition-[border-color,box-shadow,transform] hover:border-[var(--aurora-accent)] hover:shadow-md active:scale-[0.98] cursor-pointer select-none group/doc max-w-full text-left"
                >
                  <Icon name="file_text" size={14} className="text-amber-500 shrink-0" />
                  <span className="font-semibold truncate max-w-[200px] sm:max-w-[280px] text-[var(--aurora-fg1)] group-hover/doc:text-[var(--aurora-accent)] transition-colors">
                    {label}
                  </span>
                  <InspectorStatusBadge
                    cleanHref={cleanHref}
                    label={label}
                    activeText={m.openedInWorkbench}
                    idleText={m.previewInWorkbench}
                  />
                </button>
              );
            }

            const isLocal = isLocalFilePath(href);
            const internalAppPath = !isLocal ? resolveInternalAppLink(href) : null;
            if (internalAppPath) {
              return (
                <a
                  href={internalAppPath}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    if (typeof window.__memento_navigate === "function") {
                      e.preventDefault();
                      window.__memento_navigate(internalAppPath);
                    } else if (typeof window.__memento_client_push === "function") {
                      e.preventDefault();
                      window.__memento_client_push(internalAppPath);
                    }
                  }}
                  className="text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
                  {...props}
                >
                  {children}
                </a>
              );
            }
            const resolvedHref = isLocal ? resolveMediaUrl(href).downloadUrl : href;

            return (
              <a
                href={resolvedHref}
                target={isLocal ? undefined : "_blank"}
                download={isLocal ? getFilenameFromUrl(href) || true : undefined}
                rel="noopener noreferrer"
                className="text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
                {...props}
              >
                {children}
              </a>
            );
          },
          blockquote: ({ node, children, ...props }) => {
            const text = extractPlainText(children).trim();
            // 如果引用块内部实际上是执行状态或进度提示，直接展开子元素，不再嵌套大块引用框
            if (/^(?:⚡|⏳|✅|⏹️|❌)/.test(text)) {
              return <div className="my-1">{children}</div>;
            }
            const alertMatch = text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s|$)/i);
            if (alertMatch) {
              const kind = alertMatch[1].toUpperCase() as "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";
              const alertStyles: Record<
                typeof kind,
                { label: string; icon: "file_text" | "sparkles" | "zap" | "alert"; accent: string; bg: string; border: string }
              > = {
                NOTE: {
                  label: m.alertNote,
                  icon: "file_text",
                  accent: "var(--aurora-info, #2563EB)",
                  bg: "var(--aurora-info-soft, rgba(37, 99, 235, 0.08))",
                  border: "color-mix(in srgb, var(--aurora-info, #2563EB) 30%, transparent)",
                },
                TIP: {
                  label: m.alertTip,
                  icon: "sparkles",
                  accent: "var(--aurora-success, #059669)",
                  bg: "var(--aurora-success-soft, rgba(5, 150, 105, 0.08))",
                  border: "color-mix(in srgb, var(--aurora-success, #059669) 30%, transparent)",
                },
                IMPORTANT: {
                  label: m.alertImportant,
                  icon: "zap",
                  accent: "var(--aurora-accent, #2563EB)",
                  bg: "var(--aurora-accent-soft, rgba(37, 99, 235, 0.08))",
                  border: "color-mix(in srgb, var(--aurora-accent, #2563EB) 30%, transparent)",
                },
                WARNING: {
                  label: m.alertWarning,
                  icon: "alert",
                  accent: "var(--aurora-warn, #B45309)",
                  bg: "var(--aurora-warn-soft, rgba(217, 119, 6, 0.10))",
                  border: "color-mix(in srgb, var(--aurora-warn, #B45309) 32%, transparent)",
                },
                CAUTION: {
                  label: m.alertCaution,
                  icon: "alert",
                  accent: "var(--aurora-danger, #DC2626)",
                  bg: "var(--aurora-danger-soft, rgba(220, 38, 38, 0.08))",
                  border: "color-mix(in srgb, var(--aurora-danger, #DC2626) 32%, transparent)",
                },
              };
              const cfg = alertStyles[kind];
              const markerRe = /^\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i;
              let stripped = false;
              const stripFirstMarker = (nodes: ReactNode): ReactNode =>
                Children.map(nodes, (child) => {
                  if (stripped || child == null) return child;
                  if (typeof child === "string") {
                    if (markerRe.test(child)) {
                      stripped = true;
                      return child.replace(markerRe, "");
                    }
                    return child;
                  }
                  if (isValidElement<{ children?: ReactNode }>(child) && child.props?.children != null) {
                    const nextChildren = stripFirstMarker(child.props.children);
                    if (stripped) {
                      const remaining = extractPlainText(nextChildren).trim();
                      if (!remaining && Children.count(nextChildren) <= 1) {
                        return null;
                      }
                      return cloneElement(child, undefined, nextChildren);
                    }
                  }
                  return child;
                });
              const cleanedChildren = stripFirstMarker(children);
              return (
                <div
                  role="note"
                  className={`not-prose w-full box-border my-3 rounded-xl px-3.5 py-2.5 text-[var(--aurora-fg2)] ${
                    inheritFontSize ? "text-[1em]" : compactText ? "text-[13px]" : "text-[14px]"
                  } leading-relaxed`}
                  style={{
                    background: cfg.bg,
                    border: `1px solid ${cfg.border}`,
                    borderLeft: `3.5px solid ${cfg.accent}`,
                  }}
                >
                  <div
                    className="flex items-center gap-1.5 font-semibold text-xs mb-1"
                    style={{ color: cfg.accent }}
                  >
                    <Icon name={cfg.icon} size={13} />
                    <span>{cfg.label}</span>
                  </div>
                  <div className="[&>p]:my-0.5 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
                    {cleanedChildren}
                  </div>
                </div>
              );
            }
            return (
              <blockquote
                className="w-full box-border my-2.5 border-l-4 border-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] px-3.5 py-2 rounded-r-lg text-[var(--aurora-fg2)]"
                {...props}
              >
                {children}
              </blockquote>
            );
          },
          code: ({ node, className, children, ...props }) => {
            const isCodeBlock = Boolean(className && (className.includes("hljs") || className.includes("language-")));
            if (isCodeBlock) {
              return (
                <code className={className} {...props}>
                  {children}
                </code>
              );
            }

            const rawText = Array.isArray(children)
              ? children.map((c) => (typeof c === "string" ? c : "")).join("").trim()
              : typeof children === "string"
              ? children.trim()
              : "";

            const mediaType = detectMediaType(rawText);
            const isPath = (rawText.includes("/") || rawText.includes("\\")) && isLocalFilePath(rawText);

            if (mediaType !== "unknown" && isPath && inspectorActions) {
              const label = getFilenameFromUrl(rawText);
              const cleanHref = safeDecodePath(rawText);
              const codeIconName =
                mediaType === "presentation"
                  ? "layers"
                  : mediaType === "spreadsheet"
                  ? "grid"
                  : mediaType === "pdf"
                  ? "book"
                  : mediaType === "video"
                  ? "film"
                  : mediaType === "audio"
                  ? "music"
                  : "file_text";
              const typeDesc =
                mediaType === "presentation"
                  ? m.docPpt
                  : mediaType === "spreadsheet"
                  ? m.docExcel
                  : mediaType === "pdf"
                  ? m.docPdf
                  : mediaType === "video"
                  ? m.docVideo
                  : mediaType === "audio"
                  ? m.docAudio
                  : m.docOffice;

              return (
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    inspectorActions.openMediaByUrl(rawText, label);
                  }}
                  aria-label={`${m.openInWorkbench.replace(" ↗", "")} ${typeDesc}: ${label}`}
                  className="not-prose my-1.5 inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:border-[var(--aurora-accent)] hover:shadow-md active:scale-[0.98] transition-[border-color,box-shadow,transform] cursor-pointer select-none group/code max-w-full text-left"
                >
                  <Icon name={codeIconName} size={14} className="text-[var(--aurora-accent)] shrink-0" />
                  <span className="font-semibold text-xs truncate max-w-[200px] sm:max-w-[280px] text-[var(--aurora-fg1)] group-hover/code:text-[var(--aurora-accent)] transition-colors">
                    {label}
                  </span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] uppercase shrink-0">
                    {label.split(".").pop() || mediaType}
                  </span>
                  <InspectorStatusBadge
                    cleanHref={cleanHref}
                    label={label}
                    activeText={m.shownInViewport}
                    idleText={m.openInWorkbench}
                  />
                </button>
              );
            }

            return (
              <code
                className="px-1.5 py-0.5 rounded text-[0.85em] font-mono bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] border border-[var(--aurora-border)] break-words [overflow-wrap:anywhere] [box-decoration-break:clone] [-webkit-box-decoration-break:clone]"
                {...props}
              >
                {children}
              </code>
            );
          },
          h1: ({ node, children, ...props }) => (
            <h1 className={compactText ? "text-[16px] font-semibold text-[var(--aurora-fg1)] mt-2 mb-1 first:mt-0 tracking-tight" : "text-[18px] font-semibold text-[var(--aurora-fg1)] mt-3.5 mb-1.5 first:mt-0 tracking-tight"} {...props}>
              {children}
            </h1>
          ),
          h2: ({ node, children, ...props }) => (
            <h2 className={compactText ? "text-[15px] font-semibold text-[var(--aurora-fg1)] mt-2 mb-1 first:mt-0 tracking-tight" : "text-[16px] font-semibold text-[var(--aurora-fg1)] mt-3 mb-1 first:mt-0 tracking-tight"} {...props}>
              {children}
            </h2>
          ),
          h3: ({ node, children, ...props }) => (
            <h3 className={compactText ? "text-[14px] font-semibold text-[var(--aurora-fg1)] mt-1.5 mb-0.5 first:mt-0" : "text-[15px] font-semibold text-[var(--aurora-fg1)] mt-2.5 mb-1 first:mt-0"} {...props}>
              {children}
            </h3>
          ),
          h4: ({ node, children, ...props }) => (
            <h4 className="text-[14px] font-semibold text-[var(--aurora-fg2)] mt-2 mb-0.5 first:mt-0" {...props}>
              {children}
            </h4>
          ),
          h5: ({ node, children, ...props }) => (
            <h5 className="text-[13px] font-semibold text-[var(--aurora-fg2)] mt-1.5 mb-0.5 first:mt-0" {...props}>
              {children}
            </h5>
          ),
          h6: ({ node, children, ...props }) => (
            <h6 className="text-[12px] font-semibold text-[var(--aurora-fg3)] mt-1.5 mb-0.5 first:mt-0 uppercase" {...props}>
              {children}
            </h6>
          ),
          p: ({ node, children, ...props }) => {
            const textContent = extractPlainText(children).trim();
            const statusMatch = textContent.match(/^(⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*(?:\[([^\]]+)\]|(.*))$/u);
            if (statusMatch && (statusMatch[2] || statusMatch[3])) {
              const icon = statusMatch[1];
              const text = (statusMatch[2] || statusMatch[3]).trim();
              if (text.length > 0 && text.length < 240) {
                return <StatusStepItem icon={icon} text={text} />;
              }
            }

            const paragraphClass = inheritFontSize
              ? "text-[1em] leading-[1.7] my-1.5 first:mt-0 last:mb-0 text-[var(--aurora-fg1)]"
              : compactText
              ? "text-[13px] leading-[1.5] my-1 first:mt-0 last:mb-0 text-[var(--aurora-fg1)]"
              : "text-[14px] leading-[1.625] my-1.5 first:mt-0 last:mb-0 text-[var(--aurora-fg1)]";
            if (paragraphHasBlockMedia(node as HastLike | undefined)) {
              return (
                <div className={paragraphClass} {...props}>
                  {children}
                </div>
              );
            }
            return (
              <p className={paragraphClass} {...props}>
                {children}
              </p>
            );
          },
          ul: ({ node, children, ...props }) => (
            <ul
              className={
                inheritFontSize
                  ? "list-disc pl-5 my-1.5 space-y-1 text-[1em] leading-[1.7]"
                  : compactText
                  ? "list-disc pl-4 my-1 space-y-0.5 text-[13px] leading-[1.5]"
                  : "list-disc pl-5 my-1.5 space-y-1 text-[14px] leading-[1.625]"
              }
              {...props}
            >
              {children}
            </ul>
          ),
          ol: ({ node, children, ...props }) => (
            <ol
              className={
                inheritFontSize
                  ? "list-decimal pl-5 my-1.5 space-y-1 text-[1em] leading-[1.7]"
                  : compactText
                  ? "list-decimal pl-4 my-1 space-y-0.5 text-[13px] leading-[1.5]"
                  : "list-decimal pl-5 my-1.5 space-y-1 text-[14px] leading-[1.625]"
              }
              {...props}
            >
              {children}
            </ol>
          ),
          li: ({ node, children, ...props }) => (
            <li
              className={
                inheritFontSize
                  ? "text-[1em] leading-[1.7] break-words"
                  : compactText
                  ? "text-[13px] leading-[1.5] break-words"
                  : "text-[14px] leading-[1.625] break-words"
              }
              {...props}
            >
              {children}
            </li>
          ),
          hr: (props) => <hr className="my-2.5 border-[var(--aurora-border)]" {...props} />,
          // rehype-raw passes HTML's old align attribute through (<div align="center"> in READMEs)
          div: ({ node, align, className, children, style, ...props }: ComponentProps<"div"> & ExtraProps & { align?: string; "data-memento-math"?: string }) => {
            const mathMode = props["data-memento-math"];
            if (mathMode && math) {
              const rawTex = extractPlainText(children);
              const html = math.renderMath(rawTex, mathMode === "display");
              return (
                <div
                  className="memento-katex-block max-w-full min-w-0"
                  dangerouslySetInnerHTML={{ __html: html }}
                />
              );
            }
            const mergedStyle = align === "center" ? { textAlign: "center" as const, ...style } : style;
            return (
              <div className={className} style={mergedStyle} {...props}>
                {children}
              </div>
            );
          },
          span: ({ node, className, children, ...props }: ComponentProps<"span"> & ExtraProps & { "data-memento-math"?: string }) => {
            const mathMode = props["data-memento-math"];
            if (mathMode && math) {
              const rawTex = extractPlainText(children);
              const html = math.renderMath(rawTex, mathMode === "display");
              return (
                <span
                  className="memento-katex-inline"
                  dangerouslySetInnerHTML={{ __html: html }}
                />
              );
            }
            return (
              <span className={className} {...props}>
                {children}
              </span>
            );
          },
          details: ({ node, children, className, ...props }) => (
            <details className={`my-2 p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface)]/50 ${className || ""}`} {...props}>
              {children}
            </details>
          ),
          summary: ({ node, children, className, ...props }) => (
            <summary className={`font-semibold cursor-pointer select-none text-[var(--aurora-fg1)] hover:text-[var(--aurora-accent)] transition-colors ${className || ""}`} {...props}>
              {children}
            </summary>
          ),
          kbd: ({ node, children, className, ...props }) => (
            <kbd className={`px-1.5 py-0.5 text-[11px] font-mono rounded bg-[var(--aurora-chip)] border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] shadow-xs ${className || ""}`} {...props}>
              {children}
            </kbd>
          ),
    }),
    [compactMedia, compactText, inheritFontSize, inspectorActions, baseDir, math, m]
  );

  const streamingBlocks = useMemo(
    () => (isStreaming ? splitMarkdownBlocksForStreaming(formattedContent) : null),
    [isStreaming, formattedContent],
  );
  const skipHtml = needsRaw && !extras;

  return (
    <div
      className={`${baseProse} max-w-full min-w-0 break-words overflow-wrap-anywhere overflow-hidden ${className}`}
      style={inheritFontSize ? { fontSize: "inherit" } : undefined}
    >
      {streamingBlocks && streamingBlocks.length > 1 ? (
        <>
          {streamingBlocks.slice(0, -1).map((block, idx) => (
            <MemoMarkdownBlock
              key={idx}
              block={block}
              remarkPlugins={remarkPlugins}
              rehypePlugins={rehypePlugins}
              skipHtml={skipHtml}
              components={components}
            />
          ))}
          <ReactMarkdown
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins}
            skipHtml={skipHtml}
            components={components}
          >
            {streamingBlocks[streamingBlocks.length - 1]}
          </ReactMarkdown>
        </>
      ) : (
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          // Until rehype-raw is in, inline HTML would show as literal tags
          skipHtml={skipHtml}
          components={components}
        >
          {formattedContent}
        </ReactMarkdown>
      )}
    </div>
  );
});

const MarkdownViewer = memo(function MarkdownViewer(props: MarkdownViewerProps) {
  return (
    <ErrorBoundary variant="inline" resetKey={props.content}>
      <MarkdownViewerInner {...props} />
    </ErrorBoundary>
  );
});

export default MarkdownViewer;
