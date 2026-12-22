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
  loadHighlight,
  loadOptionalStyle,
  loadRawSanitize,
  loadRehypeExtras,
  useHighlight,
  useRawSanitize,
  type MathPlugins,
  type PluginList,
  type RemarkPluginList,
} from "./markdown/sanitize";
import {
  advanceStreamingMarkdownNormalization,
  normalizeMarkdownContent,
  normalizePlainMarkdownProse,
  splitMarkdownBlocksForStreaming,
  type NormalizeMarkdownOptions,
  type StreamingMarkdownNormState,
} from "./markdown/normalize";
import { buildMarkdownComponents } from "./markdown/components";
import { renderMarkdownImage, renderMarkdownLink } from "./markdown/MediaBlocks";

export {
  stripTransientStatusPrefix,
  buildMarkdownSanitizeSchema,
  loadRawSanitize,
  loadHighlight,
  loadRehypeExtras,
  normalizeMarkdownContent,
  normalizePlainMarkdownProse,
  splitMarkdownBlocksForStreaming,
  advanceStreamingMarkdownNormalization,
  type NormalizeMarkdownOptions,
};

interface MarkdownViewerProps {
  content: string;
  className?: string;
  compactMedia?: boolean;
  compactText?: boolean;
  /** Inherit font-size from parent container instead of forcing 14px/13px. */
  inheritFontSize?: boolean;
  isStreaming?: boolean;
  /** Strip `**bold**` markers in prose (default `true` for chat replies; `false` for docs/WeChat/blueprint previews). */
  stripBoldMarkers?: boolean;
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
  stripBoldMarkers = true,
  baseDir = null,
}: MarkdownViewerProps) {
  const { t } = useI18n();
  const m = t.markdown;
  const inspectorActions = useMediaInspectorActions();
  const renderedVideosRef = useRef<Set<string>>(new Set());
  // Written during render on purpose: the link renderers below read it in the same pass to show each video once
  // eslint-disable-next-line react-hooks/refs
  renderedVideosRef.current.clear();

  const normalizePlain = useMemo(
    () =>
      stripBoldMarkers
        ? normalizePlainMarkdownProse
        : (s: string) => normalizePlainMarkdownProse(s, { stripBoldMarkers: false }),
    [stripBoldMarkers],
  );
  const normalizePlainRef = useRef(normalizePlain);
  useEffect(() => {
    normalizePlainRef.current = normalizePlain;
  }, [normalizePlain]);

  // 流式渲染节流 + 增量块缓存：50ms 节流期间仅对末尾活跃块执行正则与公式归一化，已闭合前置块直接复用缓存
  const [streamingNorm, setStreamingNorm] = useState<StreamingMarkdownNormState | null>(() =>
    isStreaming ? advanceStreamingMarkdownNormalization(null, content, normalizePlain) : null,
  );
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
        setStreamingNorm((prev) =>
          advanceStreamingMarkdownNormalization(prev, pendingContentRef.current, normalizePlainRef.current),
        );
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

  const staticNormalized = useMemo(() => {
    if (isStreaming) return null;
    if (!content) return { content: "", hasMath: false };
    if (content.length > 80_000) {
      if (content.length > 1_000_000) return { content, hasMath: false };
      return prepareMarkdownWithMath(content, (s) => s, { isStreaming: false });
    }
    const sanitized = stripTransientStatusPrefix(content);
    return prepareMarkdownWithMath(sanitized, normalizePlain, { isStreaming: false });
  }, [content, isStreaming, normalizePlain]);
  const fallbackStreaming = useMemo(
    () => (isStreaming && !streamingNorm ? advanceStreamingMarkdownNormalization(null, content, normalizePlain) : null),
    [content, isStreaming, streamingNorm, normalizePlain],
  );
  const activeStreaming = isStreaming ? (streamingNorm ?? fallbackStreaming) : null;
  const formattedContent = staticNormalized ? staticNormalized.content : "";
  const streamingBlocks = activeStreaming ? activeStreaming.blocks : null;
  const hasMath = activeStreaming ? activeStreaming.hasMath : (staticNormalized?.hasMath ?? false);

  const baseProse = compactText ? "prose-compact" : "prose";
  const shouldHighlight = !isStreaming && content.length <= 60_000;
  const hasInlineHtml = useMemo(
    () => (activeStreaming ? activeStreaming.hasInlineHtml : INLINE_HTML_RE.test(formattedContent)),
    [activeStreaming, formattedContent],
  );
  const hasCodeFence = useMemo(
    () => shouldHighlight && (formattedContent.includes("```") || formattedContent.includes("~~~")),
    [shouldHighlight, formattedContent],
  );
  const needsRaw = hasInlineHtml;
  const needsMath = hasMath;
  const needsHighlight = shouldHighlight && hasCodeFence;

  const rawSanitize = useRawSanitize(needsRaw);
  const hl = useHighlight(needsHighlight);
  const math = useMathPlugins(needsMath);
  const remarkPlugins = needsMath && math ? math.remarkPlugins : REMARK_PLUGINS;
  const rehypePlugins = useMemo<PluginList>(() => {
    // Order matters: raw parses HTML first, sanitize immediately scrubs the parsed HAST before
    // math.katex marks formulas and focused syntax highlighting emits hljs classes.
    if (!needsMath || !math) {
      if (needsRaw && needsHighlight) {
        if (rawSanitize && hl) return [rawSanitize.raw, rawSanitize.sanitize, hl.highlight];
        if (rawSanitize) return rawSanitize.plugins;
        if (hl) return hl.plugins;
        return EMPTY_REHYPE_PLUGINS;
      }
      if (needsRaw) return rawSanitize ? rawSanitize.plugins : EMPTY_REHYPE_PLUGINS;
      if (needsHighlight) return hl ? hl.plugins : EMPTY_REHYPE_PLUGINS;
      return EMPTY_REHYPE_PLUGINS;
    }
    const list: PluginList = [];
    if (needsRaw && rawSanitize) list.push(rawSanitize.raw, rawSanitize.sanitize);
    list.push(math.katex);
    if (needsHighlight && hl) list.push(hl.highlight);
    return list;
  }, [needsRaw, needsMath, needsHighlight, rawSanitize, hl, math]);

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

  const skipHtml = needsRaw && !rawSanitize;
  const singleContent = streamingBlocks ? (streamingBlocks[0] ?? "") : formattedContent;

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
          {singleContent}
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
