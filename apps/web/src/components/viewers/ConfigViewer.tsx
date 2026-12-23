"use client";

import React, { useMemo, type ReactNode } from "react";
import {
  hasHighlightLanguage,
  highlightCodeToHast,
  type HastContentNode,
} from "@/components/viewers/markdown/highlight";

const LANG_MAP: Record<string, string> = {
  jsonl: "json",
  toml: "ini",
  text: "plaintext",
  markdown: "plaintext",
};

const MAX_CONFIG_HIGHLIGHT_CHARS = 200_000;

function renderConfigHastNodes(nodes: readonly HastContentNode[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (node.type === "text" && typeof node.value === "string") {
      return node.value;
    }
    if (node.type === "element" && "children" in node && Array.isArray(node.children)) {
      const rawClass = "properties" in node ? node.properties?.className : undefined;
      const cls = Array.isArray(rawClass)
        ? rawClass.map(String).filter(Boolean).join(" ")
        : typeof rawClass === "string"
          ? rawClass
          : undefined;
      const children = renderConfigHastNodes(node.children, key);
      if (!cls) return <React.Fragment key={key}>{children}</React.Fragment>;
      return (
        <span key={key} className={cls}>
          {children}
        </span>
      );
    }
    return null;
  });
}

export default function ConfigViewer({ content, language }: { content: string; language?: string }) {
  const normalizedInput = (language || "").trim().toLowerCase();
  const mappedLang = LANG_MAP[normalizedInput] || normalizedInput || "plaintext";
  const lang = hasHighlightLanguage(mappedLang) ? mappedLang : "plaintext";

  const highlighted = useMemo<ReactNode>(() => {
    if (!content || lang === "plaintext" || content.length > MAX_CONFIG_HIGHLIGHT_CHARS) {
      return content;
    }
    const nodes = highlightCodeToHast(content, lang);
    if (!nodes || nodes.length === 0) return content;
    return renderConfigHastNodes(nodes, "cfg");
  }, [content, lang]);

  return (
    <div className="rounded-lg overflow-x-auto border border-[var(--aurora-border)] bg-[var(--aurora-code-bg)] shadow-xs">
      <pre className="text-sm font-mono p-4 m-0 bg-[var(--aurora-code-bg)] text-[var(--aurora-code-fg)]">
        <code className={`language-${lang} hljs`}>{highlighted}</code>
      </pre>
    </div>
  );
}
