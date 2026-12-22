"use client";

import type { ReactNode } from "react";

interface InlineMarkdownProps {
  text: string;
  /** Strip block-level prefixes (headings, blockquotes, fenced fences, list bullets) before inline formatting. */
  stripBlockSyntax?: boolean;
  /** Optional search query to highlight inside plain text spans. */
  highlightQuery?: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isSafeHref(raw: string): boolean {
  const href = raw.trim();
  return (
    href.startsWith("https://") ||
    href.startsWith("http://") ||
    href.startsWith("/") ||
    href.startsWith("mailto:")
  );
}

/** Clean block-level markdown syntax and unclosed boundary delimiters for inline / clamped display. */
export function normalizeInlineMarkdownSource(raw: string, stripBlockSyntax = false): string {
  let out = raw;
  if (stripBlockSyntax) {
    out = out
      .replace(/```[\w-]*\n?/g, "")
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^\s*>\s?/gm, "")
      .replace(/^\s*[-*+]\s+/gm, "· ")
      .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, "")
      .replace(/^\s*\|\s*(.+?)\s*\|\s*$/gm, (_, row: string) =>
        row
          .split("|")
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(" · "),
      )
      .replace(/\n{3,}/g, "\n\n");
  }
  return out.trim();
}

const DUNDER_IDENTIFIERS = new Set([
  "init", "new", "del", "repr", "str", "bytes", "format",
  "lt", "le", "eq", "ne", "gt", "ge", "hash", "bool",
  "getattr", "getattribute", "setattr", "delattr", "dir",
  "get", "set", "delete", "slots", "class_getitem",
  "call", "len", "length_hint", "getitem", "setitem", "delitem", "missing",
  "iter", "reversed", "contains", "enter", "exit", "aenter", "aexit", "aiter", "anext", "await",
  "add", "sub", "mul", "truediv", "floordiv", "mod", "pow", "and", "or", "xor",
  "name", "main", "doc", "package", "loader", "spec", "annotations", "builtins",
  "file", "cached", "path", "all", "version", "author", "dict", "class", "bases",
  "mro", "subclasses", "module", "qualname", "func", "self", "code", "defaults",
  "globals", "closure", "future", "import", "debug",
  "proto", "defineGetter", "defineSetter", "lookupGetter", "lookupSetter", "esModule",
  "dirname", "filename",
  "LINE", "FILE", "FUNC", "FUNCTION", "DATE", "TIME", "cplusplus", "STDC",
]);

function renderHighlightedText(text: string, query: string | undefined, keyPrefix: string): ReactNode {
  const q = query?.trim();
  if (!q) return text;
  const parts = text.split(new RegExp(`(${escapeRegExp(q)})`, "gi"));
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark
        key={`${keyPrefix}-m-${idx}`}
        style={{
          background: "var(--aurora-accent-soft)",
          color: "var(--aurora-accent)",
          padding: "0 4px",
          borderRadius: 4,
          fontWeight: 500,
        }}
      >
        {part}
      </mark>
    ) : (
      <span key={`${keyPrefix}-t-${idx}`}>{part}</span>
    ),
  );
}

function renderPlainWithHighlight(text: string, query: string | undefined, keyPrefix: string): ReactNode {
  // Strip dangling unclosed emphasis markers from truncated excerpts without ever stripping
  // underscores inside identifiers such as __init__, __name__, or window.__memento_navigate.
  const cleaned = text
    .replace(/\*\*/g, "")
    .replace(/~~/g, "")
    .replace(/(^|\s)__(?=\s|$|[^\x00-\x7F])/g, "$1")
    .replace(/(?<=^|\s|[^\x00-\x7F])__(?=\s|$)/g, "");
  return renderHighlightedText(cleaned, query, keyPrefix);
}

const CODE_CHIP_STYLE = {
  padding: "1px 5px",
  borderRadius: 4,
  background: "var(--aurora-chip)",
  fontSize: "0.92em",
  fontFamily: "var(--font-mono)",
  color: "var(--aurora-accent)",
} as const;

function renderBoldInner(inner: string, query: string | undefined, keyPrefix: string): ReactNode {
  if (!inner.includes("`")) {
    return renderPlainWithHighlight(inner, query, keyPrefix);
  }
  const nodes: ReactNode[] = [];
  let lastIdx = 0;
  let partIdx = 0;
  for (const m of inner.matchAll(/`([^`\n]+)`/g)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      nodes.push(
        <span key={`${keyPrefix}-bp-${partIdx++}`}>
          {renderPlainWithHighlight(inner.slice(lastIdx, idx), query, `${keyPrefix}-bp-${partIdx}`)}
        </span>,
      );
    }
    nodes.push(
      <code key={`${keyPrefix}-bc-${partIdx++}`} style={CODE_CHIP_STYLE}>
        {renderHighlightedText(m[1] ?? "", query, `${keyPrefix}-bc-${partIdx}`)}
      </code>,
    );
    lastIdx = idx + m[0].length;
  }
  if (lastIdx < inner.length) {
    nodes.push(
      <span key={`${keyPrefix}-bt-${partIdx++}`}>
        {renderPlainWithHighlight(inner.slice(lastIdx), query, `${keyPrefix}-bt-${partIdx}`)}
      </span>,
    );
  }
  return nodes;
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*((?:`[^`\n]+`|[^*`\n]|\*(?!\*))+?)\*\*|(?<![\w.])__((?:`[^`\n]+`|[^_`\n])+?)__(?![\w(])|~~([^~\n]+)~~|\*([^*\n]+)\*)/g;

/**
 * Lightweight inline Markdown renderer for single-line / compact UI cards (todos,
 * scheduled task prompts, persona rules, search snippets) so raw **, `, ~~ and
 * [label](url) syntax never leaks directly onto screen.
 */
export function InlineMarkdown({
  text,
  stripBlockSyntax = false,
  highlightQuery,
}: InlineMarkdownProps) {
  if (!text) return null;
  const source = normalizeInlineMarkdownSource(text, stripBlockSyntax);
  if (!source) return null;

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let tokenIdx = 0;

  for (const match of source.matchAll(INLINE_TOKEN_RE)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > lastIndex) {
      nodes.push(
        <span key={`p-${tokenIdx++}`}>
          {renderPlainWithHighlight(source.slice(lastIndex, matchIndex), highlightQuery, `p-${tokenIdx}`)}
        </span>,
      );
    }

    const full = match[0];
    const linkLabel = match[2];
    const linkHref = match[3];
    const boldStar = match[4];
    const boldUnder = match[5];
    const strike = match[6];
    const italic = match[7];

    if (full.startsWith("`") && full.endsWith("`") && full.length >= 2) {
      nodes.push(
        <code key={`c-${tokenIdx++}`} style={CODE_CHIP_STYLE}>
          {renderHighlightedText(full.slice(1, -1), highlightQuery, `c-${tokenIdx}`)}
        </code>,
      );
    } else if (linkLabel != null && linkHref != null) {
      if (isSafeHref(linkHref)) {
        const isExternal = linkHref.startsWith("http://") || linkHref.startsWith("https://");
        nodes.push(
          <a
            key={`a-${tokenIdx++}`}
            href={linkHref}
            target={isExternal ? "_blank" : undefined}
            rel={isExternal ? "noopener noreferrer" : undefined}
            onClick={(e) => e.stopPropagation()}
            className="underline decoration-current/45 underline-offset-2 hover:opacity-85"
            style={{ color: "var(--aurora-accent)" }}
          >
            {renderPlainWithHighlight(linkLabel, highlightQuery, `a-${tokenIdx}`)}
          </a>,
        );
      } else {
        nodes.push(
          <span key={`l-${tokenIdx++}`}>
            {renderPlainWithHighlight(linkLabel, highlightQuery, `l-${tokenIdx}`)}
          </span>,
        );
      }
    } else if (boldStar != null) {
      nodes.push(
        <strong key={`b-${tokenIdx++}`} className="font-semibold" style={{ color: "var(--aurora-fg1)" }}>
          {renderBoldInner(boldStar, highlightQuery, `b-${tokenIdx}`)}
        </strong>,
      );
    } else if (boldUnder != null) {
      if (DUNDER_IDENTIFIERS.has(boldUnder)) {
        nodes.push(
          <span key={`dunder-${tokenIdx++}`}>
            {renderHighlightedText(full, highlightQuery, `dunder-${tokenIdx}`)}
          </span>,
        );
      } else {
        nodes.push(
          <strong key={`b-${tokenIdx++}`} className="font-semibold" style={{ color: "var(--aurora-fg1)" }}>
            {renderBoldInner(boldUnder, highlightQuery, `b-${tokenIdx}`)}
          </strong>,
        );
      }
    } else if (strike != null) {
      nodes.push(
        <del key={`s-${tokenIdx++}`} className="opacity-70">
          {renderPlainWithHighlight(strike, highlightQuery, `s-${tokenIdx}`)}
        </del>,
      );
    } else if (italic != null) {
      nodes.push(
        <em key={`i-${tokenIdx++}`} className="italic">
          {renderPlainWithHighlight(italic, highlightQuery, `i-${tokenIdx}`)}
        </em>,
      );
    }

    lastIndex = matchIndex + full.length;
  }

  if (lastIndex < source.length) {
    nodes.push(
      <span key={`t-${tokenIdx++}`}>
        {renderPlainWithHighlight(source.slice(lastIndex), highlightQuery, `t-${tokenIdx}`)}
      </span>,
    );
  }

  return <>{nodes}</>;
}
