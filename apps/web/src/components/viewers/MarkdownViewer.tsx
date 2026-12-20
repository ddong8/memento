"use client";

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { useI18n } from "@/lib/i18n";
import { stripTransientStatusPrefix } from "@/lib/text-utils";
import { useMediaInspectorActions } from "./MediaInspectorContext";
import { checkForNewBuildNow } from "@/lib/build-update";
import { prepareMarkdownWithMath } from "@/lib/markdown-math";
import { createMathMarkerTransformer, renderKatexHtml, type KatexRenderModule } from "@/lib/rehype-katex-local";
import {
  EMPTY_REHYPE_PLUGINS,
  INLINE_HTML_RE,
  REMARK_PLUGINS,
  buildMarkdownSanitizeSchema,
  loadOptionalStyle,
  loadRehypeExtras,
  useRehypeExtras,
  type MathPlugins,
  type PluginList,
  type RemarkPluginList,
} from "./markdown/sanitize";
import { normalizePlainMarkdownProse, splitMarkdownBlocksForStreaming } from "./markdown/normalize";
import { buildMarkdownComponents } from "./markdown/components";
import { renderMarkdownImage, renderMarkdownLink } from "./markdown/MediaBlocks";

export { stripTransientStatusPrefix, buildMarkdownSanitizeSchema, loadRehypeExtras, splitMarkdownBlocksForStreaming };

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

const KATEX_MACROS: Record<string, string> = {
  "\\mathbbm": "\\mathbb{#1}",
  "\\argmax": "\\operatorname*{arg\\,max}",
  "\\argmin": "\\operatorname*{arg\\,min}",
};

let mathPlugins: MathPlugins | null = null;
let mathPluginsLoading: Promise<MathPlugins> | null = null;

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
    },
  );
  return mathPluginsLoading;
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
      },
    );
    return () => {
      alive = false;
    };
  }, [needed, loaded]);
  return needed ? (loaded ?? mathPlugins) : null;
}

function normalizeMarkdownContent(content: string, isStreaming = false): { content: string; hasMath: boolean } {
  if (!content) return { content: "", hasMath: false };
  // 保护主线程：若单篇文本超过 80,000 字符（~2000行），跳过昂贵的多次正则全量扫描；
  // 线性 O(n) 公式识别在 1,000,000 字符内保持可用，确保长篇数学/科研文档中的 LaTeX 公式也能正常排版。
  if (content.length > 80_000) {
    if (content.length > 1_000_000) return { content, hasMath: false };
    return prepareMarkdownWithMath(content, (s) => s, { isStreaming });
  }
  const sanitized = stripTransientStatusPrefix(content);
  return prepareMarkdownWithMath(sanitized, normalizePlainMarkdownProse, { isStreaming });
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
    [activeContent, isStreaming],
  );

  const baseProse = compactText ? "prose-compact" : "prose";
  const shouldHighlight = !isStreaming && content.length <= 60_000;
  const hasInlineHtml = useMemo(() => INLINE_HTML_RE.test(formattedContent), [formattedContent]);
  const hasCodeFence = useMemo(
    () => formattedContent.includes("```") || formattedContent.includes("~~~"),
    [formattedContent],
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

  const components = useMemo<Components>(() => {
    const mediaCtx = { baseDir, compactMedia, compactText, inspectorActions, m };
    return {
      ...buildMarkdownComponents({ compactText, inheritFontSize, isStreaming, inspectorActions, math, m }),
      img: (props) =>
        renderMarkdownImage(props, mediaCtx, (cleanHref) => {
          const isDuplicate = renderedVideosRef.current.has(cleanHref);
          renderedVideosRef.current.add(cleanHref);
          return isDuplicate;
        }),
      a: (props) =>
        renderMarkdownLink(props, mediaCtx, (cleanHref) => {
          const isDuplicate = renderedVideosRef.current.has(cleanHref);
          renderedVideosRef.current.add(cleanHref);
          return isDuplicate;
        }),
    };
  }, [compactMedia, compactText, inheritFontSize, isStreaming, inspectorActions, baseDir, math, m]);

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
