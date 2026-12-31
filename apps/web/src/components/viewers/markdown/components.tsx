"use client";

import type { ComponentProps, CSSProperties } from "react";
import type { Components, ExtraProps } from "react-markdown";
import type { Translations } from "@/lib/i18n/zh-CN";
import type { MediaInspectorActions } from "../MediaInspectorContext";
import type { MathPlugins } from "./sanitize";
import { STATUS_LINE_RE, extractPlainText, paragraphHasBlockMedia, type HastLike } from "./normalize";
import { PreBlock } from "./PreBlock";
import { MarkdownBlockquote, StatusStepItem } from "./StatusStepItem";
import { renderMarkdownCode } from "./MediaBlocks";

export interface MarkdownComponentsParams {
  compactText: boolean;
  inheritFontSize: boolean;
  isStreaming: boolean;
  inspectorActions: MediaInspectorActions | null;
  math: MathPlugins | null;
  m: Translations["markdown"];
}

export function buildMarkdownComponents({
  compactText,
  inheritFontSize,
  isStreaming,
  inspectorActions,
  math,
  m,
}: MarkdownComponentsParams): Components {
  return {
    pre: PreBlock,
    table: ({ node: _node, children, className: tableClassName, ...props }) => {
      void _node;
      return (
        <div
          className="prose-table-wrap my-3 w-full max-w-full overflow-x-auto rounded-xl border"
          style={{ borderColor: "var(--aurora-border)" }}
        >
          <table className={tableClassName} {...props}>
            {children}
          </table>
        </div>
      );
    },
    blockquote: (props) => (
      <MarkdownBlockquote {...props} m={m} compactText={compactText} inheritFontSize={inheritFontSize} />
    ),
    code: (props) => renderMarkdownCode(props, inspectorActions, m),
    h1: ({ node: _n, children, ...props }) => {
      void _n;
      return (
        <h1
          className={
            compactText
              ? "text-[16px] font-semibold text-[var(--aurora-fg1)] mt-2 mb-1 first:mt-0 tracking-tight"
              : "text-[18px] font-semibold text-[var(--aurora-fg1)] mt-3.5 mb-1.5 first:mt-0 tracking-tight"
          }
          {...props}
        >
          {children}
        </h1>
      );
    },
    h2: ({ node: _n, children, ...props }) => {
      void _n;
      return (
        <h2
          className={
            compactText
              ? "text-[15px] font-semibold text-[var(--aurora-fg1)] mt-2 mb-1 first:mt-0 tracking-tight"
              : "text-[16px] font-semibold text-[var(--aurora-fg1)] mt-3 mb-1 first:mt-0 tracking-tight"
          }
          {...props}
        >
          {children}
        </h2>
      );
    },
    h3: ({ node: _n, children, ...props }) => {
      void _n;
      return (
        <h3
          className={
            compactText
              ? "text-[14px] font-semibold text-[var(--aurora-fg1)] mt-1.5 mb-0.5 first:mt-0"
              : "text-[15px] font-semibold text-[var(--aurora-fg1)] mt-2.5 mb-1 first:mt-0"
          }
          {...props}
        >
          {children}
        </h3>
      );
    },
    h4: ({ node: _n, children, ...props }) => {
      void _n;
      return (
        <h4 className="text-[14px] font-semibold text-[var(--aurora-fg2)] mt-2 mb-0.5 first:mt-0" {...props}>
          {children}
        </h4>
      );
    },
    h5: ({ node: _n, children, ...props }) => {
      void _n;
      return (
        <h5 className="text-[13px] font-semibold text-[var(--aurora-fg2)] mt-1.5 mb-0.5 first:mt-0" {...props}>
          {children}
        </h5>
      );
    },
    h6: ({ node: _n, children, ...props }) => {
      void _n;
      return (
        <h6 className="text-[12px] font-semibold text-[var(--aurora-fg3)] mt-1.5 mb-0.5 first:mt-0 uppercase" {...props}>
          {children}
        </h6>
      );
    },
    p: ({ node, children, ...props }) => {
      const textContent = extractPlainText(children).trim();
      const statusMatch = textContent.match(STATUS_LINE_RE);
      if (statusMatch && (statusMatch[2] || statusMatch[3])) {
        const icon = statusMatch[1]!;
        const text = (statusMatch[2] || statusMatch[3])!.trim();
        if (text.length > 0 && text.length < 240) {
          return <StatusStepItem icon={icon} text={text} isStreaming={isStreaming} />;
        }
      }

      const paragraphClass = inheritFontSize
        ? "text-[1em] leading-[1.7] my-1.5 first:mt-0 last:mb-0 text-[var(--aurora-fg1)]"
        : compactText
        ? "text-[13px] leading-[1.5] my-1 first:mt-0 last:mb-0 text-[var(--aurora-fg1)]"
        : "text-[14px] leading-[1.625] my-1.5 first:mt-0 last:mb-0 text-[var(--aurora-fg1)]";
      if (paragraphHasBlockMedia(node as HastLike | undefined)) {
        return (
          <div className={paragraphClass} {...props}>
            {children}
          </div>
        );
      }
      return (
        <p className={paragraphClass} {...props}>
          {children}
        </p>
      );
    },
    ul: ({ node: _n, children, className, ...props }) => {
      void _n;
      const isTaskList = typeof className === "string" && className.includes("contains-task-list");
      const baseClass = inheritFontSize
        ? "my-1.5 space-y-1 text-[1em] leading-[1.7]"
        : compactText
        ? "my-1 space-y-0.5 text-[13px] leading-[1.5]"
        : "my-1.5 space-y-1 text-[14px] leading-[1.625]";
      return (
        <ul
          className={
            isTaskList
              ? `list-none pl-0 ${baseClass}${className ? ` ${className}` : ""}`
              : `memento-md-ul ${baseClass}${className ? ` ${className}` : ""}`
          }
          {...props}
        >
          {children}
        </ul>
      );
    },
    ol: ({ node, children, start, className, style, ...props }) => {
      const startNum = typeof start === "number" && Number.isFinite(start) && start > 0 ? Math.floor(start) : 1;
      const liCount = Array.isArray(node?.children)
        ? node.children.filter(
            (child) =>
              child &&
              typeof child === "object" &&
              "type" in child &&
              child.type === "element" &&
              "tagName" in child &&
              child.tagName === "li",
          ).length
        : 0;
      const maxNum = startNum + Math.max(1, liCount) - 1;
      const markerWidth = maxNum >= 100 ? "2.45em" : maxNum >= 10 ? "1.85em" : "1.25em";
      const baseClass = inheritFontSize
        ? "my-1.5 space-y-1 text-[1em] leading-[1.7]"
        : compactText
        ? "my-1 space-y-0.5 text-[13px] leading-[1.5]"
        : "my-1.5 space-y-1 text-[14px] leading-[1.625]";
      const mergedStyle = {
        ...style,
        counterReset: `memento-ol ${startNum - 1}`,
        "--ol-marker-w": markerWidth,
      } as CSSProperties;
      return (
        <ol
          start={start}
          style={mergedStyle}
          className={`memento-md-ol ${baseClass}${className ? ` ${className}` : ""}`}
          {...props}
        >
          {children}
        </ol>
      );
    },
    li: ({ node: _n, children, className, ...props }) => {
      void _n;
      const isTaskItem = typeof className === "string" && className.includes("task-list-item");
      const textClass = inheritFontSize
        ? "text-[1em] leading-[1.7]"
        : compactText
        ? "text-[13px] leading-[1.5]"
        : "text-[14px] leading-[1.625]";
      if (isTaskItem) {
        return (
          <li className={`${textClass} break-words ${className}`} {...props}>
            {children}
          </li>
        );
      }
      return (
        <li
          className={`memento-md-li ${textClass}${className ? ` ${className}` : ""}`}
          {...props}
        >
          <div className="min-w-0 flex-1 break-words [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
            {children}
          </div>
        </li>
      );
    },
    hr: (props) => <hr className="my-2.5 border-[var(--aurora-border)]" {...props} />,
    div: ({
      node: _n,
      align,
      className: divClass,
      children,
      style,
      ...props
    }: ComponentProps<"div"> & ExtraProps & { align?: string; "data-memento-math"?: string }) => {
      void _n;
      const mathMode = props["data-memento-math"];
      if (mathMode && math) {
        const rawTex = extractPlainText(children);
        const html = math.renderMath(rawTex, mathMode === "display");
        return <div className="memento-katex-block max-w-full min-w-0" dangerouslySetInnerHTML={{ __html: html }} />;
      }
      const mergedStyle = align === "center" ? { textAlign: "center" as const, ...style } : style;
      return (
        <div className={divClass} style={mergedStyle} {...props}>
          {children}
        </div>
      );
    },
    span: ({
      node: _n,
      className: spanClass,
      children,
      ...props
    }: ComponentProps<"span"> & ExtraProps & { "data-memento-math"?: string }) => {
      void _n;
      const mathMode = props["data-memento-math"];
      if (mathMode && math) {
        const rawTex = extractPlainText(children);
        const html = math.renderMath(rawTex, mathMode === "display");
        return <span className="memento-katex-inline" dangerouslySetInnerHTML={{ __html: html }} />;
      }
      return (
        <span className={spanClass} {...props}>
          {children}
        </span>
      );
    },
    details: ({ node: _n, children, className: detailsClass, ...props }) => {
      void _n;
      return (
        <details
          className={`my-2 p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface)]/50 ${detailsClass || ""}`}
          {...props}
        >
          {children}
        </details>
      );
    },
    summary: ({ node: _n, children, className: summaryClass, ...props }) => {
      void _n;
      return (
        <summary
          className={`font-semibold cursor-pointer select-none text-[var(--aurora-fg1)] hover:text-[var(--aurora-accent)] transition-colors ${summaryClass || ""}`}
          {...props}
        >
          {children}
        </summary>
      );
    },
    kbd: ({ node: _n, children, className: kbdClass, ...props }) => {
      void _n;
      return (
        <kbd
          className={`px-1.5 py-0.5 text-[11px] font-mono rounded bg-[var(--aurora-chip)] border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] shadow-xs ${kbdClass || ""}`}
          {...props}
        >
          {children}
        </kbd>
      );
    },
  };
}
