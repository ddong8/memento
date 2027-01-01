import "./hljs.css";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

export interface HastTextNode {
  type: "text";
  value: string;
}

export interface HastElementNode {
  type: "element";
  tagName: string;
  properties: {
    className?: unknown;
    [key: string]: unknown;
  };
  children: HastContentNode[];
}

interface HastRootNode {
  type: "root";
  children: HastContentNode[];
}

export type HastContentNode =
  | HastTextNode
  | HastElementNode
  | { type: string; children?: HastContentNode[]; value?: string };

class HastEmitter {
  private readonly classPrefix: string;
  readonly root: HastRootNode;
  private readonly stack: Array<HastRootNode | HastElementNode>;

  constructor(options: { classPrefix?: string }) {
    this.classPrefix = options.classPrefix ?? "hljs-";
    this.root = { type: "root", children: [] };
    this.stack = [this.root];
  }

  addText(value: string): void {
    if (!value) return;
    const current = this.stack[this.stack.length - 1]!;
    const tail = current.children[current.children.length - 1];
    if (tail && tail.type === "text" && typeof tail.value === "string") {
      tail.value += value;
    } else {
      current.children.push({ type: "text", value });
    }
  }

  startScope(rawName: unknown): void {
    this.openNode(String(rawName));
  }

  endScope(): void {
    this.closeNode();
  }

  openNode(name: string): void {
    const className = name.split(".").map((part, idx) =>
      idx > 0 ? `${part}${"_".repeat(idx)}` : `${this.classPrefix}${part}`,
    );
    const current = this.stack[this.stack.length - 1]!;
    const child: HastElementNode = {
      type: "element",
      tagName: "span",
      properties: { className },
      children: [],
    };
    current.children.push(child);
    this.stack.push(child);
  }

  closeNode(): void {
    if (this.stack.length > 1) {
      this.stack.pop();
    }
  }

  __addSublanguage(other: HastEmitter, name?: string): void {
    const current = this.stack[this.stack.length - 1]!;
    const nodes = other.root.children;
    if (name) {
      current.children.push({
        type: "element",
        tagName: "span",
        properties: { className: [name] },
        children: nodes,
      });
    } else {
      current.children.push(...nodes);
    }
  }

  finalize(): void {
    // no-op
  }

  toHTML(): string {
    return "";
  }
}

export const FOCUSED_HIGHLIGHT_LANGUAGES = [
  "bash",
  "c",
  "cpp",
  "css",
  "diff",
  "dockerfile",
  "go",
  "ini",
  "java",
  "javascript",
  "json",
  "markdown",
  "plaintext",
  "python",
  "rust",
  "shell",
  "sql",
  "typescript",
  "xml",
  "yaml",
] as const;

const hljsInstance = hljs.newInstance();
hljsInstance.registerLanguage("bash", bash);
hljsInstance.registerLanguage("c", c);
hljsInstance.registerLanguage("cpp", cpp);
hljsInstance.registerLanguage("css", css);
hljsInstance.registerLanguage("diff", diff);
hljsInstance.registerLanguage("dockerfile", dockerfile);
hljsInstance.registerLanguage("go", go);
hljsInstance.registerLanguage("ini", ini);
hljsInstance.registerLanguage("java", java);
hljsInstance.registerLanguage("javascript", javascript);
hljsInstance.registerLanguage("json", json);
hljsInstance.registerLanguage("markdown", markdown);
hljsInstance.registerLanguage("plaintext", plaintext);
hljsInstance.registerLanguage("python", python);
hljsInstance.registerLanguage("rust", rust);
hljsInstance.registerLanguage("shell", shell);
hljsInstance.registerLanguage("sql", sql);
hljsInstance.registerLanguage("typescript", typescript);
hljsInstance.registerLanguage("xml", xml);
hljsInstance.registerLanguage("yaml", yaml);

hljsInstance.registerAliases(["sh", "zsh"], { languageName: "bash" });
hljsInstance.registerAliases(["console", "shellsession"], { languageName: "shell" });
hljsInstance.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljsInstance.registerAliases(["ts", "tsx", "mts", "cts"], { languageName: "typescript" });
hljsInstance.registerAliases(["py"], { languageName: "python" });
hljsInstance.registerAliases(["jsonl", "jsonc"], { languageName: "json" });
hljsInstance.registerAliases(["yml"], { languageName: "yaml" });
hljsInstance.registerAliases(["html", "xhtml", "svg"], { languageName: "xml" });
hljsInstance.registerAliases(["md"], { languageName: "markdown" });
hljsInstance.registerAliases(["patch"], { languageName: "diff" });
hljsInstance.registerAliases(["toml", "conf", "cfg", "env"], { languageName: "ini" });
hljsInstance.registerAliases(["golang"], { languageName: "go" });
hljsInstance.registerAliases(["rs"], { languageName: "rust" });
hljsInstance.registerAliases(["c++", "cc", "cxx", "hpp"], { languageName: "cpp" });
hljsInstance.registerAliases(["docker"], { languageName: "dockerfile" });
hljsInstance.registerAliases(["text", "txt"], { languageName: "plaintext" });

hljsInstance.configure({
  classPrefix: "hljs-",
  __emitter: HastEmitter as unknown as NonNullable<Parameters<typeof hljsInstance.configure>[0]["__emitter"]>,
});

function readNodeText(node: HastContentNode): string {
  if (node.type === "text" && typeof node.value === "string") return node.value;
  if (!("children" in node) || !Array.isArray(node.children)) return "";
  let out = "";
  for (const child of node.children) {
    out += readNodeText(child);
  }
  return out;
}

function readCodeLanguage(node: HastElementNode): string | false | undefined {
  const raw = node.properties?.className;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/\s+/) : [];
  let lang: string | undefined;
  for (const item of list) {
    const val = String(item);
    if (val === "no-highlight" || val === "nohighlight") return false;
    if (!lang && val.startsWith("lang-")) lang = val.slice(5);
    if (!lang && val.startsWith("language-")) lang = val.slice(9);
  }
  return lang;
}

function walkTree(node: HastContentNode | HastRootNode, parent: HastContentNode | HastRootNode | null): void {
  if (
    node.type === "element" &&
    "tagName" in node &&
    node.tagName === "code" &&
    parent &&
    parent.type === "element" &&
    "tagName" in parent &&
    parent.tagName === "pre"
  ) {
    const lang = readCodeLanguage(node);
    if (!lang) return;
    const normalized = lang.toLowerCase();
    if (!hljsInstance.getLanguage(normalized)) return;

    const existingClasses = Array.isArray(node.properties.className) ? node.properties.className : [];
    if (!existingClasses.includes("hljs")) {
      node.properties.className = ["hljs", ...existingClasses];
    }

    const codeText = readNodeText(node);
    const result = hljsInstance.highlight(codeText, { language: normalized, ignoreIllegals: true }) as unknown as {
      _emitter?: HastEmitter;
    };
    const highlightedChildren = result._emitter?.root.children;
    if (highlightedChildren && highlightedChildren.length > 0) {
      node.children = highlightedChildren;
    }
    return;
  }

  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      walkTree(child, node);
    }
  }
}

/**
 * Focused HAST syntax-highlighting transformer built directly on `highlight.js/lib/core`
 * with common developer languages (avoids pulling all 37 `lowlight` common grammars).
 */
export function createFocusedHighlightTransformer() {
  return function focusedHighlightTransformer(tree: unknown) {
    if (!tree || typeof tree !== "object") return;
    walkTree(tree as HastRootNode, null);
  };
}

export interface CodeLineToken {
  text: string;
  className?: string;
}

const MAX_HIGHLIGHT_CHARS = 120_000;
const MAX_HIGHLIGHT_LINES = 4_000;

const EXT_TO_HLJS_LANG: Record<string, string> = {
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
  jsonl: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
  css: "css",
  scss: "css",
  less: "css",
  html: "xml",
  htm: "xml",
  xml: "xml",
  xhtml: "xml",
  svg: "xml",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  go: "go",
  rs: "rust",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  toml: "ini",
  ini: "ini",
  conf: "ini",
  cfg: "ini",
  env: "ini",
  diff: "diff",
  patch: "diff",
  dockerfile: "dockerfile",
  md: "markdown",
  markdown: "markdown",
};

export function hasHighlightLanguage(language: string | null | undefined): boolean {
  if (!language) return false;
  const normalized = language.trim().toLowerCase();
  return Boolean(normalized && hljsInstance.getLanguage(normalized));
}

/**
 * Highlights source code into HAST nodes using the single shared focused `hljsInstance`
 * (never touches the global `highlight.js` singleton). Returns `null` for unsupported
 * languages or errors.
 */
export function highlightCodeToHast(
  code: string,
  language: string | null | undefined,
): HastContentNode[] | null {
  if (!code || !language) return null;
  const normalized = language.trim().toLowerCase();
  if (!normalized || !hljsInstance.getLanguage(normalized)) return null;
  try {
    const result = hljsInstance.highlight(code, {
      language: normalized,
      ignoreIllegals: true,
    }) as unknown as { _emitter?: HastEmitter };
    const nodes = result._emitter?.root.children;
    return nodes && nodes.length > 0 ? nodes : null;
  } catch {
    return null;
  }
}

export function resolveHighlightLanguage(ext: string): string | null {
  const normalized = ext.trim().toLowerCase().replace(/^\./, "");
  if (!normalized) return null;
  const mapped = EXT_TO_HLJS_LANG[normalized];
  if (!mapped) return null;
  return hljsInstance.getLanguage(mapped) ? mapped : null;
}

function appendTokenTextToLines(
  lines: Array<Array<CodeLineToken>>,
  text: string,
  className?: string,
): void {
  const segments = text.split("\n");
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) {
      lines.push([]);
    }
    const seg = segments[i]!;
    if (!seg) continue;
    const currentLine = lines[lines.length - 1]!;
    const prev = currentLine[currentLine.length - 1];
    if (prev && prev.className === className) {
      prev.text += seg;
    } else if (className) {
      currentLine.push({ text: seg, className });
    } else {
      currentLine.push({ text: seg });
    }
  }
}

function collectHastTokensToLines(
  nodes: HastContentNode[],
  inheritedClassName: string | undefined,
  lines: Array<Array<CodeLineToken>>,
): void {
  for (const node of nodes) {
    if (node.type === "text" && typeof node.value === "string") {
      appendTokenTextToLines(lines, node.value, inheritedClassName);
      continue;
    }
    if (node.type === "element" && "children" in node && Array.isArray(node.children)) {
      const rawClass = "properties" in node ? node.properties?.className : undefined;
      const ownClasses = Array.isArray(rawClass)
        ? rawClass.map(String).filter(Boolean)
        : typeof rawClass === "string"
        ? rawClass.split(/\s+/).filter(Boolean)
        : [];
      const nextClassName = ownClasses.length > 0 ? ownClasses.join(" ") : inheritedClassName;
      collectHastTokensToLines(node.children, nextClassName, lines);
    }
  }
}

/**
 * Safely tokenize source code into per-line React-renderable `{ text, className }` spans
 * using the focused `hljs` instance + `HastEmitter` (zero raw HTML / zero `dangerouslySetInnerHTML`).
 * Returns `null` when the extension is unsupported or the file exceeds performance guard limits.
 */
export function tokenizeCodeToLines(
  code: string,
  ext: string,
): Array<Array<CodeLineToken>> | null {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const language = resolveHighlightLanguage(ext);
  if (!language) return null;

  const normalizedCode = code.replace(/\r\n?/g, "\n");
  let lineCount = 1;
  for (let i = 0; i < normalizedCode.length; i++) {
    if (normalizedCode.charCodeAt(i) === 10) {
      lineCount++;
      if (lineCount > MAX_HIGHLIGHT_LINES) return null;
    }
  }

  try {
    const result = hljsInstance.highlight(normalizedCode, {
      language,
      ignoreIllegals: true,
    }) as unknown as { _emitter?: HastEmitter };
    const rootChildren = result._emitter?.root.children;
    if (!rootChildren || rootChildren.length === 0) return null;
    const lines: Array<Array<CodeLineToken>> = [[]];
    collectHastTokensToLines(rootChildren, undefined, lines);
    return lines;
  } catch {
    return null;
  }
}
