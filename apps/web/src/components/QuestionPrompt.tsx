"use client";

import { useState, useId, useRef, useEffect } from "react";
import type { TaskEvent } from "@memento/core";
import { authFetch, getApiBase } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { Icon } from "./aurora/Icon";
import MarkdownViewer from "./viewers/MarkdownViewer";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

interface NormalizedOption {
  label: string;
  description?: string;
  value: string;
}

export interface QuestionPromptProps {
  questionEvent: TaskEvent & {
    id?: string;
    tool?: string;
    /** Short label the agent gives the question (Claude Code / Codex) */
    header?: string;
    question?: string;
    options?: Array<{ label: string; description?: string; value?: string } | string>;
    is_multi_select?: boolean;
    status?: "waiting" | "answered";
    answer?: string;
  };
  taskId?: string;
  disabled?: boolean;
  onAnswered?: (answer: string) => void;
}

export function QuestionPrompt({ questionEvent, taskId, disabled, onAnswered }: QuestionPromptProps) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const inputId = useId();

  const isAnswered = questionEvent.status === "answered" || Boolean(questionEvent.answer);
  // The task ended with the question unanswered (stopped, or the agent gave up): nothing takes an answer now
  const ended = Boolean(disabled) && !isAnswered;
  const qText = questionEvent.question || (isZh ? "请确认下一步操作" : "Please confirm next action");

  // Normalize options
  const options: NormalizedOption[] = (questionEvent.options || []).map((opt) => {
    if (typeof opt === "string") {
      return { label: opt, value: opt };
    }
    return {
      label: opt.label || opt.value || "",
      description: opt.description,
      value: opt.value || opt.label || "",
    };
  });

  const [selectedMulti, setSelectedMulti] = useState<string[]>([]);
  const [customText, setCustomText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [localAnswer, setLocalAnswer] = useState<string | null>(questionEvent.answer || null);
  const [errorNote, setErrorNote] = useState<string | null>(null);

  const sendAnswer = async (answerText: string) => {
    const val = answerText.trim();
    if (!val || submitting || disabled || !taskId) return;

    setSubmitting(true);
    setErrorNote(null);
    try {
      const res = await authFetch(`${getApiBase()}/api/tasks/${taskId}/input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The id routes the answer to this question; the device sends it back the way the agent takes answers
        body: JSON.stringify({ input: val, question_id: questionEvent.id }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean };
      if (data.ok) {
        setLocalAnswer(val);
        onAnswered?.(val);
      } else {
        setErrorNote(isZh ? "发送失败，任务可能已结束" : "Failed to send input");
      }
    } catch {
      setErrorNote(isZh ? "网络异常，发送失败" : "Network error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSingleOptionClick = (opt: NormalizedOption) => {
    sendAnswer(opt.value);
  };

  const handleToggleMulti = (val: string) => {
    setSelectedMulti((prev) =>
      prev.includes(val) ? prev.filter((x) => x !== val) : [...prev, val]
    );
  };

  const handleMultiSubmit = () => {
    if (selectedMulti.length > 0) {
      sendAnswer(selectedMulti.join(", "));
    }
  };

  const currentAnswer = localAnswer || questionEvent.answer;

  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isAnswered && containerRef.current) {
      const timer = setTimeout(() => {
        try {
          containerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        } catch (err) { logWebDiagIfUnexpected("QuestionPrompt:QuestionPrompt", err); }
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [isAnswered]);

  return (
    <div
      ref={containerRef}
      id={`question-prompt-${questionEvent.id || taskId || "active"}`}
      style={{
        margin: "10px 0",
        padding: "12px 14px",
        borderRadius: 12,
        background: isAnswered
          ? "var(--aurora-success-soft)"
          : ended
            ? "var(--aurora-chip)"
            : "var(--aurora-warn-soft)",
        border: `1px solid ${
          isAnswered
            ? "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
            : ended
              ? "var(--aurora-border)"
              : "color-mix(in srgb, var(--aurora-warn) 40%, transparent)"
        }`,
        boxShadow: isAnswered || ended
          ? "0 2px 8px -1px rgba(0,0,0,0.04)"
          : "0 0 0 1px color-mix(in srgb, var(--aurora-warn) 20%, transparent), 0 4px 16px -2px color-mix(in srgb, var(--aurora-warn) 14%, transparent)",
        transition: "background-color 0.25s ease, border-color 0.25s ease, box-shadow 0.25s ease",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 8,
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 22,
              height: 22,
              borderRadius: 6,
              background: isAnswered
                ? "var(--aurora-success-soft)"
                : "var(--aurora-warn-soft)",
              color: isAnswered ? "var(--aurora-success)" : "var(--aurora-warn)",
            }}
          >
            <Icon name={isAnswered ? "check" : "message"} size={13} />
          </div>
          <span
            style={{
              fontSize: 12.5,
              fontWeight: 600,
              color: isAnswered ? "var(--aurora-fg1)" : ended ? "var(--aurora-fg2)" : "var(--aurora-warn)",
            }}
          >
            {isAnswered
              ? (isZh ? "已完成确认回复" : "Question Answered")
              : ended
                ? (isZh ? "这个问题没有收到回复，任务已结束" : "The task ended before this was answered")
                : (isZh ? "Agent 正在询问并等待回复" : "Agent is waiting for your response")}
          </span>
        </div>

        <span
          style={{
            fontSize: 11,
            padding: "2px 8px",
            borderRadius: 10,
            fontWeight: 500,
            background: isAnswered ? "var(--aurora-success-soft)" : ended ? "var(--aurora-chip)" : "var(--aurora-warn-soft)",
            color: isAnswered ? "var(--aurora-success)" : ended ? "var(--aurora-fg3)" : "var(--aurora-warn)",
          }}
        >
          {isAnswered ? (isZh ? "已回复" : "Answered") : ended ? (isZh ? "已结束" : "Ended") : (isZh ? "等待交互" : "Waiting")}
        </span>
      </div>

      {/* Question Content */}
      <div
        style={{
          fontSize: 13.5,
          lineHeight: 1.55,
          color: "var(--aurora-fg1)",
          marginBottom: isAnswered ? 4 : 10,
        }}
      >
        {questionEvent.header && (
          <span
            style={{
              display: "inline-block",
              marginBottom: 4,
              padding: "1px 6px",
              borderRadius: 6,
              fontSize: 11,
              fontWeight: 600,
              background: "var(--aurora-chip)",
              color: "var(--aurora-fg2)",
            }}
          >
            {questionEvent.header}
          </span>
        )}
        <div className="font-medium">
          <MarkdownViewer content={qText} compactText compactMedia inheritFontSize />
        </div>
      </div>

      {/* Answered View */}
      {isAnswered && (
        <div
          style={{
            fontSize: 12.5,
            color: "var(--aurora-fg2)",
            display: "flex",
            alignItems: "center",
            gap: 6,
            marginTop: 4,
          }}
        >
          <span style={{ color: "var(--aurora-success)", fontWeight: 600 }}>
            {isZh ? "回复内容：" : "Response: "}
          </span>
          <span style={{ fontWeight: 500 }}>{currentAnswer || (isZh ? "已确认" : "Confirmed")}</span>
        </div>
      )}

      {/* Interactive Options View (greyed once the task ended: answer in the composer instead) */}
      {!isAnswered && ended && (
        <div style={{ fontSize: 11.5, color: "var(--aurora-fg3)", marginBottom: 8 }}>
          {isZh ? "选项已不能点击；要回答，直接在下方输入框发给它，会接着这个会话继续。" : "These can't be picked any more; answer in the message box below and the session goes on."}
        </div>
      )}
      {!isAnswered && (
        <div style={ended ? { opacity: 0.55, pointerEvents: "none" } : undefined}>
          {/* Options List */}
          {options.length > 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                marginBottom: 10,
              }}
            >
              {options.map((opt, idx) => {
                const isSelected = selectedMulti.includes(opt.value);
                const isMulti = Boolean(questionEvent.is_multi_select);

                return (
                  <button
                    key={`${opt.value}-${idx}`}
                    type="button"
                    disabled={disabled || submitting}
                    onClick={() => {
                      if (isMulti) {
                        handleToggleMulti(opt.value);
                      } else {
                        handleSingleOptionClick(opt);
                      }
                    }}
                    className="active:scale-[0.99]"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "8px 12px",
                      borderRadius: 8,
                      border: `1px solid ${
                        isSelected
                          ? "var(--aurora-accent)"
                          : "var(--aurora-border-strong)"
                      }`,
                      background: isSelected
                        ? "var(--aurora-accent-soft)"
                        : "var(--aurora-surface-solid)",
                      color: "var(--aurora-fg1)",
                      cursor: disabled || submitting ? "default" : "pointer",
                      textAlign: "left",
                      transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.15s ease",
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div data-question-option-label="true" style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.45 }}>
                        <MarkdownViewer content={opt.label} compactText compactMedia inheritFontSize />
                      </div>
                      {opt.description && (
                        <div
                          data-question-option-desc="true"
                          className="[&_p]:!text-[var(--aurora-fg3)] [&_li]:!text-[var(--aurora-fg3)]"
                          style={{
                            fontSize: 12.5,
                            lineHeight: 1.5,
                            color: "var(--aurora-fg3)",
                            marginTop: 2,
                          }}
                        >
                          <MarkdownViewer content={opt.description} compactText compactMedia inheritFontSize />
                        </div>
                      )}
                    </div>
                    {isMulti ? (
                      <div
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: 4,
                          border: `1.5px solid ${isSelected ? "var(--aurora-send-bg)" : "var(--aurora-border-strong)"}`,
                          background: isSelected ? "var(--aurora-send-bg)" : "transparent",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          color: "var(--aurora-send-fg)",
                          flexShrink: 0,
                        }}
                      >
                        {isSelected && <Icon name="check" size={11} />}
                      </div>
                    ) : (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: "var(--aurora-accent)",
                          fontWeight: 500,
                          flexShrink: 0,
                        }}
                      >
                        {isZh ? "选择" : "Select"}
                      </div>
                    )}
                  </button>
                );
              })}

              {/* Multi-select confirm button */}
              {questionEvent.is_multi_select && (
                <button
                  type="button"
                  disabled={disabled || submitting || selectedMulti.length === 0}
                  onClick={handleMultiSubmit}
                  className="bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] disabled:opacity-60 disabled:hover:bg-[var(--aurora-send-bg)] transition-colors"
                  style={{
                    alignSelf: "flex-end",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "6px 14px",
                    borderRadius: 7,
                    fontSize: 12,
                    fontWeight: 500,
                    border: "none",
                    cursor: disabled || submitting || selectedMulti.length === 0 ? "default" : "pointer",
                  }}
                >
                  {submitting ? (isZh ? "提交中..." : "Submitting...") : (isZh ? "确认选择" : "Confirm Selection")}
                </button>
              )}
            </div>
          )}

          {/* Custom Text / Write-in Input */}
          <div style={{ display: "flex", gap: 6, marginTop: options.length > 0 ? 6 : 0 }}>
            <input
              id={inputId}
              value={customText}
              disabled={disabled || submitting}
              onChange={(e) => setCustomText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  sendAnswer(customText);
                }
              }}
              placeholder={
                options.length > 0
                  ? (isZh ? "或输入自定义回复..." : "Or type custom response...")
                  : (isZh ? "输入回答并按回车发送..." : "Type answer and press Enter...")
              }
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 12.5,
                padding: "7px 10px",
                borderRadius: 8,
                border: "1px solid var(--aurora-border-strong)",
                background: "var(--aurora-surface-solid)",
                color: "var(--aurora-fg1)",
              }}
            />
            <button
              type="button"
              disabled={disabled || submitting || !customText.trim()}
              onClick={() => sendAnswer(customText)}
              aria-label={isZh ? "发送回答" : "Send answer"}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 34,
                borderRadius: 8,
                border: "1px solid var(--aurora-accent)",
                background: "var(--aurora-accent-soft)",
                color: "var(--aurora-accent)",
                cursor: disabled || submitting || !customText.trim() ? "default" : "pointer",
                opacity: disabled || submitting || !customText.trim() ? 0.5 : 1,
              }}
            >
              <Icon name="message" size={14} />
            </button>
          </div>

          {errorNote && (
            <div style={{ fontSize: 11.5, color: "var(--aurora-danger)", marginTop: 4 }}>
              {errorNote}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
