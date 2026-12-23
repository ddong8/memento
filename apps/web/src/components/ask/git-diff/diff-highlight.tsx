"use client";

import React, { type ReactNode } from "react";
import {
  hasHighlightLanguage,
  highlightCodeToHast,
  resolveHighlightLanguage,
  type HastContentNode,
} from "@/components/viewers/markdown/highlight";

export function inferDiffLanguage(filePath?: string): string | null {
  if (!filePath) return null;
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (!base) return null;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = base.slice(dot + 1);
  return resolveHighlightLanguage(ext);
}

/** Theme-aware token classes readable on both light and dark diff backgrounds across all skins. */
function tokenScopeClass(scope: string): string | undefined {
  const root = scope.split(".")[0] ?? scope;
  switch (root) {
    case "keyword":
    case "selector-tag":
    case "doctag":
    case "meta":
    case "tag":
    case "name":
      return "text-[var(--aurora-accent)]";
    case "string":
    case "regexp":
    case "template-tag":
    case "addition":
      return "text-[var(--aurora-success)]";
    case "number":
    case "literal":
    case "symbol":
    case "bullet":
      return "text-[var(--aurora-warn)]";
    case "title":
    case "section":
    case "attr":
    case "attribute":
    case "type":
    case "built_in":
    case "class":
    case "selector-class":
    case "selector-id":
      return "text-[var(--aurora-info)]";
    case "comment":
    case "quote":
      return "text-[var(--aurora-fg4)] italic";
    case "deletion":
      return "text-[var(--aurora-danger)]";
    default:
      return undefined;
  }
}

function scopeFromHastClassName(raw: unknown): string {
  const list = Array.isArray(raw)
    ? raw.map(String).filter(Boolean)
    : typeof raw === "string"
      ? raw.split(/\s+/).filter(Boolean)
      : [];
  if (list.length === 0) return "";
  return list
    .map((part, idx) => {
      if (idx === 0 && part.startsWith("hljs-")) return part.slice(5);
      if (idx > 0) {
        const suffix = "_".repeat(idx);
        return part.endsWith(suffix) ? part.slice(0, -suffix.length) : part;
      }
      return part;
    })
    .join(".");
}

function renderHastNodes(nodes: readonly HastContentNode[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (node.type === "text" && typeof node.value === "string") {
      return node.value;
    }
    if (node.type === "element" && "children" in node && Array.isArray(node.children)) {
      const rawClass = "properties" in node ? node.properties?.className : undefined;
      const scope = scopeFromHastClassName(rawClass);
      const cls = tokenScopeClass(scope);
      const children = renderHastNodes(node.children, key);
      if (!cls) return <React.Fragment key={key}>{children}</React.Fragment>;
      return (
        <span key={key} data-diff-token={scope} className={cls}>
          {children}
        </span>
      );
    }
    return null;
  });
}

const MAX_CACHE_ENTRIES = 1600;
const lineCache = new Map<string, ReactNode>();

/** Highlights one diff code line into safe React nodes using the shared focused highlight registry. */
export function renderHighlightedDiffLine(line: string, language: string | null): ReactNode {
  if (!line || !language || line.length > 400 || !hasHighlightLanguage(language)) {
    return line;
  }
  const cacheKey = `${language}\0${line}`;
  const cached = lineCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const nodes = highlightCodeToHast(line, language);
  if (!nodes || nodes.length === 0) return line;
  const rendered = renderHastNodes(nodes, "t");
  if (lineCache.size >= MAX_CACHE_ENTRIES) {
    lineCache.clear();
  }
  lineCache.set(cacheKey, rendered);
  return rendered;
}
