import type { ReactNode } from "react";
import { prepareMarkdownWithMath } from "@/lib/markdown-math";
import { stripTransientStatusPrefix } from "@/lib/text-utils";
import { detectMediaType } from "../media-utils";
import { INLINE_HTML_RE } from "./sanitize";

/** What a rendered child element looks like from outside: enough to read a code block's language and text. */
export type ElementLike = { props?: { className?: string; children?: ReactNode } } | null | undefined;

export type HastLike = {
  type?: string;
  tagName?: string;
  properties?: { href?: unknown };
  children?: HastLike[];
};

/** Media links that render as block players/cards (`a` renderer); a <p> can't hold their <div>s. */
const BLOCK_LINK_MEDIA = new Set(["video", "audio", "subtitle"]);

export const STATUS_LINE_RE = /^(\u26A1|\u23F3|\u2705|\u23F9\uFE0F?|\u274C|\u{1F233})\s*(?:\[([^\]]+)\]|(.*))$/u;
export const STATUS_BLOCKQUOTE_RE = /^(?:\u26A1|\u23F3|\u2705|\u23F9\uFE0F?|\u274C)/u;

/**
 * Whether a paragraph holds something the renderers turn into a block (every image: preview, video or
 * audio player; a video/audio/subtitle link). Such a paragraph is rendered as a <div>: a <div> inside a
 * <p> is invalid HTML, the browser closes the <p> early and React reports a hydration mismatch.
 */
export function paragraphHasBlockMedia(node: HastLike | undefined): boolean {
  for (const child of node?.children ?? []) {
    if (child.type !== "element") continue;
    if (child.tagName === "img") return true;
    if (child.tagName === "a" && BLOCK_LINK_MEDIA.has(detectMediaType(String(child.properties?.href ?? "")))) {
      return true;
    }
    if (paragraphHasBlockMedia(child)) return true;
  }
  return false;
}

export function extractPlainText(children: unknown): string {
  if (children == null) return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(extractPlainText).join("");
  const inner = typeof children === "object" ? (children as ElementLike)?.props?.children : undefined;
  if (inner) {
    return extractPlainText(inner);
  }
  return "";
}

export interface NormalizeMarkdownOptions {
  isStreaming?: boolean;
  /** Strip `**bold**` markers from prose (default `true` for chat replies; `false` for docs/WeChat/blueprints). */
  stripBoldMarkers?: boolean;
}

export function normalizePlainMarkdownProse(
  text: string,
  opts?: { stripBoldMarkers?: boolean },
): string {
  const stripBold = opts?.stripBoldMarkers ?? true;
  // 0. 去除代码块/公式外的 Markdown 加粗符号 **（保留代码块与公式内部语法与标点）
  let out = stripBold ? text.replace(/\*\*([^\n*]+?)\*\*/g, "$1") : text;

  // 1. 规范化 Unicode 圆点列表符 (• 或 · 或 ⁃ 或 ‣) 为标准 Markdown 列表符 (- )，保留已有行首缩进深度
  out = out.replace(/(^|\n)([ \t]*)[•·⁃‣][ \t]+/g, "$1$2- ");

  // 2. 保持 1) 2) 3) 序号为标准统一列表项，严禁随意将序号转为 ### 标题导致字号忽大忽小

  // 3. 剥离执行步骤行前误加的 blockquote 引用符 "> "，保留已有缩进
  out = out.replace(/(^|\n)([ \t]*)>[ \t]*(?=(?:\u26A1|\u23F3|\u2705|\u23F9\uFE0F?|\u274C|\u{1F233})\s*\[)/gu, "$1$2");

  // 4. 将被连在同一行或紧邻的执行步骤/思考进度标记切分为独立段落（强制独立换行）
  out = out.replace(
    /((?:\u26A1|\u23F3|\u2705|\u23F9\uFE0F?|\u274C|\u{1F233})\s*\[[^\]]+\]|\[(?:Checking|Verifying|Deploying|Building|Starting|Testing)[^\]]*\])/gu,
    "\n\n$1\n\n",
  );

  // 5. 消除连续换行中的残留多余空格，并规范化为双换行段落分隔
  out = out.replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n");

  // 6. 防止分割线 (--- 或 ===) 与前一行普通正文紧贴，导致被 CommonMark 误解析为巨大的 Setext 标题
  out = out.replace(/([^\n])\n(-{3,}|={3,})\s*(?:\n|$)/g, "$1\n\n$2\n\n");

  // 7. 执行进度与保活心跳去重：消除连续刷屏的重复心跳
  const lines = out.split("\n");
  const filteredLines: string[] = [];
  let lastHeartbeatTask = "";

  for (const line of lines) {
    const trimmed = line.trim();
    const hbMatch = trimmed.match(/^\u23F3\s*\[(?:后台任务\s+(\S+)\s+(?:执行中|持续执行|启动)|模型思考推理中)/u);
    if (hbMatch) {
      const taskKey = hbMatch[1] || "thinking";
      if (taskKey === lastHeartbeatTask) {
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

export function normalizeMarkdownContent(
  content: string,
  isStreamingOrOpts: boolean | NormalizeMarkdownOptions = false,
  extraOpts?: { stripBoldMarkers?: boolean },
): { content: string; hasMath: boolean } {
  const isStreaming =
    typeof isStreamingOrOpts === "boolean"
      ? isStreamingOrOpts
      : Boolean(isStreamingOrOpts?.isStreaming);
  const stripBoldMarkers =
    typeof isStreamingOrOpts === "boolean"
      ? (extraOpts?.stripBoldMarkers ?? true)
      : (isStreamingOrOpts?.stripBoldMarkers ?? true);

  if (!content) return { content: "", hasMath: false };
  // 保护主线程：若单篇文本超过 80,000 字符（~2000行），跳过昂贵的多次正则全量扫描；
  // 线性 O(n) 公式识别在 1,000,000 字符内保持可用，确保长篇数学/科研文档中的 LaTeX 公式也能正常排版。
  if (content.length > 80_000) {
    if (content.length > 1_000_000) return { content, hasMath: false };
    return prepareMarkdownWithMath(content, (s) => s, { isStreaming });
  }
  const sanitized = stripTransientStatusPrefix(content);
  const proseFn = stripBoldMarkers
    ? normalizePlainMarkdownProse
    : (s: string) => normalizePlainMarkdownProse(s, { stripBoldMarkers: false });
  return prepareMarkdownWithMath(sanitized, proseFn, { isStreaming });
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

const LINK_REF_DEF_RE = /^[ \t]{0,3}\[[^\]]+\]:[ \t]/m;
const TRAILING_TRANSIENT_STATUS_RE =
  /\s*(?:\[STATUS_STILL_RUNNING:[^\]]*\]|(?:⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*\[(?:后台任务|模型思考|等待用户|工具|任务在后台)[^\]]*\])\s*$/u;
const HEARTBEAT_LINE_RE = /^\u23F3\s*\[(?:后台任务\s+\S+\s+(?:执行中|持续执行|启动)|模型思考推理中)/u;
const LATEX_ENV_OPEN_RE =
  /\\begin\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?|eqnarray\*?|split|cases|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|matrix|smallmatrix)\}/g;
const LATEX_ENV_CLOSE_RE =
  /\\end\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?|eqnarray\*?|split|cases|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|matrix|smallmatrix)\}/g;

export interface StreamingMarkdownNormState {
  /** Exact LF-normalized raw input prefix already settled into `settledNormBlocks`. */
  rawSettledPrefix: string;
  /** Normalized content for each settled leading block (stable references for MemoMarkdownBlock). */
  settledNormBlocks: readonly string[];
  settledHasMath: boolean;
  settledHasInlineHtml: boolean;
  activeNormBlock: string;
  activeHasMath: boolean;
  activeHasInlineHtml: boolean;
  /** Combined blocks to render (`[...settledNormBlocks, activeNormBlock]`). */
  blocks: readonly string[];
  hasMath: boolean;
  hasInlineHtml: boolean;
}

interface RawSplitResult {
  settled: string[];
  /** Character offset in `input` where `activeRaw` starts (right after the last settled blank-line separator). */
  settledEndOffset: number;
  activeRaw: string;
}

function splitRawStreamingBlocksWithOffsets(input: string, minLength: number): RawSplitResult {
  if (!input || input.length < minLength || !input.includes("\n\n")) {
    return { settled: [], settledEndOffset: 0, activeRaw: input };
  }
  if (LINK_REF_DEF_RE.test(input)) {
    return { settled: [], settledEndOffset: 0, activeRaw: input };
  }

  const settled: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  let inDollarMath = false;
  let inBracketMath = false;
  let latexEnvDepth = 0;
  let detailsDepth = 0;

  let blockStart = 0;
  let blockLastNonEmptyEnd = 0;
  let lastNonEmptyLine = "";
  let pos = 0;
  const len = input.length;

  while (pos < len) {
    const nl = input.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const line = input.slice(pos, lineEnd);
    const trimmed = line.trim();

    if (!inDollarMath && !inBracketMath && latexEnvDepth === 0) {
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
        inDollarMath = !inDollarMath;
      }
      if (!inDollarMath) {
        if (!inBracketMath) {
          const openBracket = line.indexOf("\\[");
          if (openBracket !== -1 && line.indexOf("\\]", openBracket + 2) === -1) {
            inBracketMath = true;
          }
        } else if (line.includes("\\]")) {
          inBracketMath = false;
        }
        const opens = line.match(LATEX_ENV_OPEN_RE);
        if (opens) latexEnvDepth += opens.length;
        const closes = line.match(LATEX_ENV_CLOSE_RE);
        if (closes) latexEnvDepth = Math.max(0, latexEnvDepth - closes.length);
        if (!inBracketMath && latexEnvDepth === 0) {
          if (/<details\b/i.test(line)) detailsDepth += 1;
          if (/<\/details>/i.test(line)) detailsDepth = Math.max(0, detailsDepth - 1);
        }
      }
    }

    if (
      trimmed === "" &&
      !fence &&
      !inDollarMath &&
      !inBracketMath &&
      latexEnvDepth === 0 &&
      detailsDepth === 0
    ) {
      // Peek ahead past consecutive blank lines to find the next non-empty line.
      let scan = nl === -1 ? len : nl + 1;
      let nextLineStart = -1;
      let nextLine = "";
      while (scan < len) {
        const peekNl = input.indexOf("\n", scan);
        const peekEnd = peekNl === -1 ? len : peekNl;
        const cand = input.slice(scan, peekEnd);
        if (cand.trim() !== "") {
          nextLineStart = scan;
          nextLine = cand;
          break;
        }
        scan = peekNl === -1 ? len : peekNl + 1;
      }

      if (nextLineStart !== -1 && blockLastNonEmptyEnd > blockStart) {
        const unsafeSplit =
          /^[ \t]{0,3}(?:=+|-+)\s*$/.test(nextLine) ||
          /^[ \t]{4,}\S/.test(nextLine) ||
          /^\[\^/.test(nextLine.trim()) ||
          HEARTBEAT_LINE_RE.test(lastNonEmptyLine);
        if (!unsafeSplit) {
          settled.push(input.slice(blockStart, blockLastNonEmptyEnd));
          blockStart = nextLineStart;
          blockLastNonEmptyEnd = nextLineStart;
          lastNonEmptyLine = "";
          pos = nextLineStart;
          continue;
        }
      }
    } else if (trimmed !== "") {
      blockLastNonEmptyEnd = lineEnd;
      lastNonEmptyLine = trimmed;
    }

    if (nl === -1) break;
    pos = nl + 1;
  }

  return {
    settled,
    settledEndOffset: blockStart,
    activeRaw: input.slice(blockStart),
  };
}

function normalizeSingleBlock(
  block: string,
  totalLength: number,
  isStreaming: boolean,
  normalizePlain: (text: string) => string,
): { content: string; hasMath: boolean; hasInlineHtml: boolean } {
  if (!block) return { content: "", hasMath: false, hasInlineHtml: false };
  if (totalLength > 1_000_000) {
    return { content: block, hasMath: false, hasInlineHtml: INLINE_HTML_RE.test(block) };
  }
  const proseFn = totalLength > 80_000 ? (s: string) => s : normalizePlain;
  const res = prepareMarkdownWithMath(block, proseFn, { isStreaming });
  return {
    content: res.content,
    hasMath: res.hasMath,
    hasInlineHtml: INLINE_HTML_RE.test(res.content),
  };
}

/**
 * Incrementally normalizes streaming Markdown so previously settled leading blocks reuse their
 * cached normalized output verbatim and each 50ms streaming tick only normalizes the trailing
 * active block (eliminating O(N^2) full-document regex passes on long streaming responses).
 */
export function advanceStreamingMarkdownNormalization(
  prev: StreamingMarkdownNormState | null,
  rawContent: string,
  normalizePlain: (text: string) => string = normalizePlainMarkdownProse,
): StreamingMarkdownNormState {
  if (!rawContent) {
    return {
      rawSettledPrefix: "",
      settledNormBlocks: [],
      settledHasMath: false,
      settledHasInlineHtml: false,
      activeNormBlock: "",
      activeHasMath: false,
      activeHasInlineHtml: false,
      blocks: [""],
      hasMath: false,
      hasInlineHtml: false,
    };
  }

  const lf = rawContent.includes("\r") ? rawContent.replace(/\r\n?/g, "\n") : rawContent;
  const totalLen = lf.length;

  // Incremental fast path: previous settled prefix still matches the leading bytes of the stream.
  if (prev && prev.settledNormBlocks.length > 0 && lf.length >= prev.rawSettledPrefix.length && lf.startsWith(prev.rawSettledPrefix)) {
    const tailRaw = lf.slice(prev.rawSettledPrefix.length);
    if (!tailRaw.includes("<think>") && !LINK_REF_DEF_RE.test(tailRaw)) {
      const split = splitRawStreamingBlocksWithOffsets(tailRaw, 0);
      let nextSettled = prev.settledNormBlocks;
      let nextSettledHasMath = prev.settledHasMath;
      let nextSettledHasInlineHtml = prev.settledHasInlineHtml;
      let nextPrefix = prev.rawSettledPrefix;

      if (split.settled.length > 0) {
        const appended: string[] = [];
        for (const blk of split.settled) {
          const norm = normalizeSingleBlock(blk, totalLen, false, normalizePlain);
          if (norm.content) appended.push(norm.content);
          if (norm.hasMath) nextSettledHasMath = true;
          if (norm.hasInlineHtml) nextSettledHasInlineHtml = true;
        }
        nextSettled = appended.length > 0 ? [...prev.settledNormBlocks, ...appended] : prev.settledNormBlocks;
        nextPrefix = lf.slice(0, prev.rawSettledPrefix.length + split.settledEndOffset);
      }

      const cleanedTail = split.activeRaw.replace(TRAILING_TRANSIENT_STATUS_RE, "").trim();
      const activeNorm = normalizeSingleBlock(cleanedTail, totalLen, true, normalizePlain);
      const blocks = activeNorm.content ? [...nextSettled, activeNorm.content] : nextSettled.length > 0 ? nextSettled : [""];

      return {
        rawSettledPrefix: nextPrefix,
        settledNormBlocks: nextSettled,
        settledHasMath: nextSettledHasMath,
        settledHasInlineHtml: nextSettledHasInlineHtml,
        activeNormBlock: activeNorm.content,
        activeHasMath: activeNorm.hasMath,
        activeHasInlineHtml: activeNorm.hasInlineHtml,
        blocks,
        hasMath: nextSettledHasMath || activeNorm.hasMath,
        hasInlineHtml: nextSettledHasInlineHtml || activeNorm.hasInlineHtml,
      };
    }
  }

  // Cold / reset path: sanitize once, split closed blocks from trailing active block, and cache settled prefix.
  const sanitized = totalLen > 80_000 ? lf : stripTransientStatusPrefix(lf);
  const canCacheOffset = !lf.includes("<think>") && !LINK_REF_DEF_RE.test(sanitized);
  const split = splitRawStreamingBlocksWithOffsets(sanitized, 400);

  if (split.settled.length === 0) {
    const single = normalizeSingleBlock(sanitized, totalLen, true, normalizePlain);
    return {
      rawSettledPrefix: "",
      settledNormBlocks: [],
      settledHasMath: false,
      settledHasInlineHtml: false,
      activeNormBlock: single.content,
      activeHasMath: single.hasMath,
      activeHasInlineHtml: single.hasInlineHtml,
      blocks: [single.content],
      hasMath: single.hasMath,
      hasInlineHtml: single.hasInlineHtml,
    };
  }

  const settledNormBlocks: string[] = [];
  let settledHasMath = false;
  let settledHasInlineHtml = false;
  for (const blk of split.settled) {
    const norm = normalizeSingleBlock(blk, totalLen, false, normalizePlain);
    if (norm.content) settledNormBlocks.push(norm.content);
    if (norm.hasMath) settledHasMath = true;
    if (norm.hasInlineHtml) settledHasInlineHtml = true;
  }

  const activeNorm = normalizeSingleBlock(split.activeRaw.trim(), totalLen, true, normalizePlain);

  // Map sanitized settled prefix back to exact raw LF prefix so subsequent ticks can startsWith() in O(1).
  let rawSettledPrefix = "";
  if (canCacheOffset) {
    const sanitizedPrefix = sanitized.slice(0, split.settledEndOffset);
    const idxInLf = lf.indexOf(sanitizedPrefix);
    if (idxInLf !== -1) {
      rawSettledPrefix = lf.slice(0, idxInLf + sanitizedPrefix.length);
    }
  }

  const blocks = activeNorm.content
    ? [...settledNormBlocks, activeNorm.content]
    : settledNormBlocks.length > 0
      ? settledNormBlocks
      : [""];

  return {
    rawSettledPrefix,
    settledNormBlocks,
    settledHasMath,
    settledHasInlineHtml,
    activeNormBlock: activeNorm.content,
    activeHasMath: activeNorm.hasMath,
    activeHasInlineHtml: activeNorm.hasInlineHtml,
    blocks,
    hasMath: settledHasMath || activeNorm.hasMath,
    hasInlineHtml: settledHasInlineHtml || activeNorm.hasInlineHtml,
  };
}
