"use client";

import React, { type ReactNode } from "react";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

interface TokenTextNode {
  kind: "text";
  value: string;
}

interface TokenScopeNode {
  kind: "scope";
  scope: string;
  children: TokenNode[];
}

type TokenNode = TokenTextNode | TokenScopeNode;

class DiffTokenEmitter {
  readonly root: TokenScopeNode = { kind: "scope", scope: "", children: [] };
  private readonly stack: TokenScopeNode[] = [this.root];

  addText(value: string): void {
    if (!value) return;
    const current = this.stack[this.stack.length - 1]!;
    const tail = current.children[current.children.length - 1];
    if (tail && tail.kind === "text") {
      tail.value += value;
    } else {
      current.children.push({ kind: "text", value });
    }
  }

  startScope(rawName: unknown): void {
    this.openNode(String(rawName));
  }

  endScope(): void {
    this.closeNode();
  }

  openNode(name: string): void {
    const current = this.stack[this.stack.length - 1]!;
    const child: TokenScopeNode = { kind: "scope", scope: name, children: [] };
    current.children.push(child);
    this.stack.push(child);
  }

  closeNode(): void {
    if (this.stack.length > 1) {
      this.stack.pop();
    }
  }

  __addSublanguage(other: DiffTokenEmitter, name?: string): void {
    const current = this.stack[this.stack.length - 1]!;
    if (name) {
      current.children.push({ kind: "scope", scope: name, children: other.root.children });
    } else {
      current.children.push(...other.root.children);
    }
  }

  finalize(): void {
    // no-op
  }

  toHTML(): string {
    return "";
  }
}

const diffHljs = hljs.newInstance();
diffHljs.registerLanguage("bash", bash);
diffHljs.registerLanguage("c", c);
diffHljs.registerLanguage("cpp", cpp);
diffHljs.registerLanguage("css", css);
diffHljs.registerLanguage("dockerfile", dockerfile);
diffHljs.registerLanguage("go", go);
diffHljs.registerLanguage("ini", ini);
diffHljs.registerLanguage("java", java);
diffHljs.registerLanguage("javascript", javascript);
diffHljs.registerLanguage("json", json);
diffHljs.registerLanguage("markdown", markdown);
diffHljs.registerLanguage("python", python);
diffHljs.registerLanguage("rust", rust);
diffHljs.registerLanguage("shell", shell);
diffHljs.registerLanguage("sql", sql);
diffHljs.registerLanguage("typescript", typescript);
diffHljs.registerLanguage("xml", xml);
diffHljs.registerLanguage("yaml", yaml);

diffHljs.configure({
  classPrefix: "hljs-",
  __emitter: DiffTokenEmitter as unknown as NonNullable<Parameters<typeof diffHljs.configure>[0]["__emitter"]>,
});

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  json: "json",
  jsonc: "json",
  jsonl: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  css: "css",
  scss: "css",
  less: "css",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  go: "go",
  rs: "rust",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  md: "markdown",
  mdx: "markdown",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  env: "ini",
};

export function inferDiffLanguage(filePath?: string): string | null {
  if (!filePath) return null;
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (!base) return null;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = base.slice(dot + 1);
  return EXT_TO_LANG[ext] ?? null;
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

function renderTokenNodes(nodes: readonly TokenNode[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (node.kind === "text") return node.value;
    const cls = tokenScopeClass(node.scope);
    const children = renderTokenNodes(node.children, key);
    if (!cls) return <React.Fragment key={key}>{children}</React.Fragment>;
    return (
      <span key={key} data-diff-token={node.scope} className={cls}>
        {children}
      </span>
    );
  });
}

const MAX_CACHE_ENTRIES = 1600;
const lineCache = new Map<string, ReactNode>();

/** Highlights one diff code line into safe React nodes using focused highlight.js/lib/core. */
export function renderHighlightedDiffLine(line: string, language: string | null): ReactNode {
  if (!line || !language || line.length > 400 || !diffHljs.getLanguage(language)) {
    return line;
  }
  const cacheKey = `${language}\0${line}`;
  const cached = lineCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const res = diffHljs.highlight(line, { language, ignoreIllegals: true }) as unknown as {
      _emitter?: DiffTokenEmitter;
    };
    const nodes = res._emitter?.root.children;
    if (!nodes || nodes.length === 0) return line;
    const rendered = renderTokenNodes(nodes, "t");
    if (lineCache.size >= MAX_CACHE_ENTRIES) {
      lineCache.clear();
    }
    lineCache.set(cacheKey, rendered);
    return rendered;
  } catch {
    return line;
  }
}
