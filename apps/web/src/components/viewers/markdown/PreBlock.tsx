"use client";

import { useMemo, useRef, useState, type ComponentProps } from "react";
import dynamic from "next/dynamic";
import type { ExtraProps } from "react-markdown";
import { Icon } from "@/components/aurora/Icon";
import { fmt, useI18n } from "@/lib/i18n";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { extractPlainText, type ElementLike } from "./normalize";

const MermaidBlock = dynamic(
  () => import("../MermaidBlock").then((m) => m.MermaidBlock),
  {
    ssr: false,
    loading: () => (
      <div className="not-prose my-3 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] p-6 flex items-center justify-center text-xs text-[var(--aurora-fg3)] min-h-[120px]">
        <span>正在加载 Mermaid 图表...</span>
      </div>
    ),
  },
);

export function PreBlock({ children, ...props }: ComponentProps<"pre"> & ExtraProps) {
  const { t } = useI18n();
  const m = t.markdown;
  const [copied, setCopied] = useState(false);
  const [copiedApply, setCopiedApply] = useState(false);
  const [isWrap, setIsWrap] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  const codeElement = (Array.isArray(children) ? children[0] : children) as ElementLike;
  const langMatch = codeElement?.props?.className?.match(/language-([a-zA-Z0-9_-]+)/);
  const lang = (langMatch ? langMatch[1] : "").toLowerCase();

  const codeText = useMemo(() => {
    if (typeof codeElement?.props?.children === "string") {
      return codeElement.props.children;
    }
    return extractPlainText(codeElement?.props?.children);
  }, [codeElement]);

  const isMermaid = useMemo(() => {
    return (
      lang === "mermaid" ||
      (!lang &&
        /^\s*(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|journey|gantt|pie|gitGraph)\b/m.test(
          codeText,
        ))
    );
  }, [lang, codeText]);

  const lineCount = useMemo(() => {
    if (!codeText) return 0;
    return codeText.trim().split("\n").length;
  }, [codeText]);

  const isDiff = useMemo(() => {
    return (
      lang === "diff" ||
      lang === "patch" ||
      codeText.startsWith("diff --git") ||
      (codeText.includes("--- ") && codeText.includes("+++ "))
    );
  }, [lang, codeText]);

  const diffLines = useMemo(() => {
    if (!isDiff || !codeText) return null;
    const raw = codeText.endsWith("\n") ? codeText.slice(0, -1) : codeText;
    return raw.split("\n");
  }, [isDiff, codeText]);

  if (isMermaid && codeText.trim()) {
    return <MermaidBlock code={codeText} />;
  }

  const handleCopy = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const text = codeText || (preRef.current ? preRef.current.innerText || "" : "");
    if (text) {
      navigator.clipboard
        .writeText(text)
        .then(() => {
          setCopied(true);
          triggerHapticFeedback(12);
          setTimeout(() => setCopied(false), 2000);
        })
        .catch((err) => {
          logWebDiagIfUnexpected("MarkdownViewer:handleCopy", err);
        });
    }
  };

  const handleCopyApply = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const text = codeText || (preRef.current ? preRef.current.innerText || "" : "");
    if (!text) return;
    const cmd = `git apply << 'EOF'\n${text.trim()}\nEOF`;
    navigator.clipboard
      .writeText(cmd)
      .then(() => {
        setCopiedApply(true);
        triggerHapticFeedback(12);
        setTimeout(() => setCopiedApply(false), 2000);
      })
      .catch((err) => {
        logWebDiagIfUnexpected("MarkdownViewer:handleCopyApply", err);
      });
  };

  return (
    <div className="not-prose relative group/code my-3 rounded-xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-code-bg)] shadow-xs">
      <div className="flex items-center justify-between flex-wrap gap-1.5 px-3.5 py-1.5 bg-[var(--aurora-code-surface)] border-b border-[var(--aurora-border)] text-[11px] text-[var(--aurora-fg3)] font-mono select-none">
        <div className="flex items-center gap-2">
          {isDiff ? (
            <span className="font-semibold text-emerald-500 flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              DIFF / PATCH
            </span>
          ) : (
            <span className="font-semibold">{lang ? lang.toUpperCase() : "CODE"}</span>
          )}
          {lineCount > 1 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg4)]">
              {fmt(m.lines, { count: lineCount })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {isDiff && (
            <button
              type="button"
              onClick={handleCopyApply}
              aria-label={m.copyGitApplyAria}
              className="memento-touch-target inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium text-emerald-500 hover:text-emerald-400 hover:bg-emerald-500/10 border border-emerald-500/20 transition-colors cursor-pointer"
            >
              <Icon name={copiedApply ? "check" : "zap"} size={11} />
              <span>{copiedApply ? m.copiedCommand : m.copyGitApply}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setIsWrap((w) => !w)}
            aria-label={isWrap ? m.switchToSingleLine : m.switchToWrap}
            className="memento-touch-target inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)] hover:bg-[var(--aurora-surface-mute)] transition-colors cursor-pointer"
          >
            <Icon name={isWrap ? "layers" : "arrow_right"} size={11} />
            <span>{isWrap ? m.wrap : m.singleLine}</span>
          </button>
          <button
            type="button"
            onClick={handleCopy}
            aria-label={m.copyCodeAria}
            className="memento-touch-target inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-mute)] transition-colors cursor-pointer"
          >
            <Icon name={copied ? "check" : "copy"} size={11} />
            <span>{copied ? m.copied : m.copy}</span>
          </button>
        </div>
      </div>
      <pre
        ref={preRef}
        data-codeblock-pre="1"
        className={`${diffLines ? "py-3 px-0" : "p-3.5"} m-0 rounded-none shadow-none bg-[var(--aurora-code-bg)] text-[var(--aurora-code-fg)] text-[13px] font-mono leading-relaxed select-text ${
          isWrap ? "whitespace-pre-wrap break-all overflow-x-hidden" : "overflow-x-auto whitespace-pre"
        }`}
        {...props}
      >
        {diffLines ? (
          <code className={codeElement?.props?.className} data-diff-block="1">
            {diffLines.map((line, i) => {
              const isMeta =
                line.startsWith("+++ ") ||
                line.startsWith("--- ") ||
                line.startsWith("diff ") ||
                line.startsWith("index ");
              const lineClass = isMeta
                ? "code-diff-line code-diff-line-meta"
                : line.startsWith("+")
                  ? "code-diff-line code-diff-line-add"
                  : line.startsWith("-")
                    ? "code-diff-line code-diff-line-del"
                    : line.startsWith("@@")
                      ? "code-diff-line code-diff-line-hunk"
                      : "code-diff-line";
              return (
                <span key={i} className={lineClass}>
                  {line || " "}
                </span>
              );
            })}
          </code>
        ) : (
          children
        )}
      </pre>
    </div>
  );
}
