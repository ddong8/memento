import type { ReactNode } from "react";
import { detectMediaType } from "../media-utils";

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

export function normalizePlainMarkdownProse(text: string): string {
  // 0. 去除代码块/公式外的 Markdown 加粗符号 **（保留代码块与公式内部语法与标点）
  let out = text.replace(/\*\*([^\n*]+?)\*\*/g, "$1");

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
