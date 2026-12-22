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

function renderPlainWithHighlight(text: string, query: string | undefined, keyPrefix: string): ReactNode {
  // Strip any leftover unmatched emphasis/code markers from truncated excerpts
  const cleaned = text.replace(/\*\*/g, "").replace(/__/g, "").replace(/~~/g, "");
  const q = query?.trim();
  if (!q) return cleaned;
  const parts = cleaned.split(new RegExp(`(${escapeRegExp(q)})`, "gi"));
  if (parts.length <= 1) return cleaned;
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

const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*)/g;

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
        <code
          key={`c-${tokenIdx++}`}
          style={{
            padding: "1px 5px",
            borderRadius: 4,
            background: "var(--aurora-chip)",
            fontSize: "0.92em",
            fontFamily: "var(--font-mono)",
            color: "var(--aurora-accent)",
          }}
        >
          {renderPlainWithHighlight(full.slice(1, -1), highlightQuery, `c-${tokenIdx}`)}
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
    } else if (boldStar != null || boldUnder != null) {
      const inner = boldStar ?? boldUnder ?? "";
      nodes.push(
        <strong key={`b-${tokenIdx++}`} className="font-semibold" style={{ color: "var(--aurora-fg1)" }}>
          {renderPlainWithHighlight(inner, highlightQuery, `b-${tokenIdx}`)}
        </strong>,
      );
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
