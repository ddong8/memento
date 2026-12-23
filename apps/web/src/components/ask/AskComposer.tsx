"use client";

import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { DeviceSummary } from "@/lib/api-client";
import type { ExecutionMode, Turn } from "@/lib/ask/turns";
import { isDeviceOnline } from "@/lib/ask/devices";
import { Icon } from "@/components/aurora/Icon";
import { triggerHaptic } from "@/lib/haptics";
import { SuggestedDevicePill } from "@/components/ask/AskInputBanners";

export interface AskComposerHandle {
  getValue: () => string;
  setValue: (next: string | ((prev: string) => string)) => void;
  focus: () => void;
  resetHistory: () => void;
}

export interface AskComposerProps {
  initialValue?: string;
  onCacheSync?: (val: string) => void;
  onSendText: (trimmedText: string) => void;
  onStop: () => void;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  onOpenFilePicker: () => void;
  onToggleVoice: () => void;
  onFocusMobileCollapse: () => void;
  onWarmupAsk: () => void;
  onDeviceSwitch: (deviceId: string) => void;
  turnsRef: RefObject<Turn[]>;
  bottomRef: RefObject<HTMLDivElement | null>;
  devices: DeviceSummary[];
  selectedDevice: string;
  configLocked: boolean;
  executionMode: ExecutionMode;
  streaming: boolean;
  isReconnecting: boolean;
  isRecordingVoice: boolean;
  attachedImageCount: number;
  attachedFileCount?: number;
  isUploadingAttachments?: boolean;
  placeholderText: string;
  compactPlaceholderText?: string;
  sendLabel: string;
  stopLabel: string;
  isZh: boolean;
  /** Compact borderless config trigger strip rendered on the left of the bottom toolbar. */
  toolbarLeftSlot?: ReactNode;
}

function supportsFieldSizing(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
}

function computeSuggestedDevice(
  input: string,
  devices: DeviceSummary[],
  selectedDevice: string,
  isZh: boolean
) {
  if (!input || !devices || devices.length <= 1) return null;
  const lower = input.toLowerCase();
  const osOf = (d?: DeviceSummary) => {
    const n = (d?.name || "").toLowerCase();
    if (n.includes("windows") || n.startsWith("desktop-") || n.startsWith("laptop-")) return "windows";
    if (n.includes("darwin") || n.includes("mac")) return "mac";
    if (n.includes("linux")) return "linux";
    return "";
  };
  const currentOs = osOf(devices.find((d) => d.device_id === selectedDevice));
  const firstOf = (os: string) =>
    devices.filter((d) => osOf(d) === os).sort((a, b) => Number(isDeviceOnline(b)) - Number(isDeviceOnline(a)))[0];

  const hasWinPath = /\b[cd]:[\\/]/.test(lower) || /\b(powershell|cmd\.exe|choco|winget)\b/.test(lower);
  if (hasWinPath && currentOs !== "windows") {
    const winDev = firstOf("windows");
    if (winDev) return { device: winDev, reason: isZh ? "检测到 Windows 路径/命令" : "Windows path/command detected" };
  }

  const hasMacPath = /(^|[\s"'`(=])\/users\//.test(lower) || lower.includes(".app/") || /\b(brew\s+|osascript|launchctl)\b/.test(lower);
  if (hasMacPath && currentOs !== "mac") {
    const macDev = firstOf("mac");
    if (macDev) return { device: macDev, reason: isZh ? "检测到 macOS 路径/命令" : "macOS path/command detected" };
  }

  return null;
}

/**
 * Isolated composer holding input state so typing never triggers
 * full AskPage re-renders, and using CSS `field-sizing: content` (with a single-read rAF
 * fallback) to eliminate per-keystroke synchronous layout thrashing.
 */
export const AskComposer = memo(
  forwardRef<AskComposerHandle, AskComposerProps>(function AskComposer(
    {
      initialValue = "",
      onCacheSync,
      onSendText,
      onStop,
      onPaste,
      onOpenFilePicker,
      onToggleVoice,
      onFocusMobileCollapse,
      onWarmupAsk,
      onDeviceSwitch,
      turnsRef,
      bottomRef,
      devices,
      selectedDevice,
      configLocked,
      executionMode,
      streaming,
      isReconnecting,
      isRecordingVoice,
      attachedImageCount,
      attachedFileCount = 0,
      isUploadingAttachments = false,
      placeholderText,
      compactPlaceholderText,
      sendLabel,
      stopLabel,
      isZh,
      toolbarLeftSlot,
    },
    ref
  ) {
    const [input, setInputState] = useState<string>(initialValue);
    const inputRef = useRef<string>(initialValue);

    const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const promptHistoryIdxRef = useRef<number>(-1);
    const promptDraftRef = useRef<string>("");
    const lastHeightRef = useRef<number>(44);
    const lastLenRef = useRef<number>(initialValue.length);
    const resizeRafRef = useRef<number>(0);

    useEffect(() => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
      const mq = window.matchMedia("(max-width: 639px)");
      const update = () => setIsNarrowViewport(mq.matches);
      update();
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }, []);

    // Debounced copy for OS-path device recommendation so regexes don't run synchronously on every key
    const [debouncedInput, setDebouncedInput] = useState<string>(initialValue);
    useEffect(() => {
      if (!input) return;
      const timer = setTimeout(() => setDebouncedInput(input), 220);
      return () => clearTimeout(timer);
    }, [input]);

    const applyValue = useCallback(
      (next: string | ((prev: string) => string)) => {
        setInputState((prev) => {
          const resolved = typeof next === "function" ? next(prev) : next;
          inputRef.current = resolved;
          onCacheSync?.(resolved);
          return resolved;
        });
      },
      [onCacheSync]
    );

    useImperativeHandle(
      ref,
      () => ({
        getValue: () => inputRef.current,
        setValue: applyValue,
        focus: () => textareaRef.current?.focus(),
        resetHistory: () => {
          promptHistoryIdxRef.current = -1;
          promptDraftRef.current = "";
        },
      }),
      [applyValue]
    );

    // Fallback auto-resize only on browsers without CSS `field-sizing: content`.
    // Never resets height to 24px on growth and never reads scrollHeight twice.
    useEffect(() => {
      if (supportsFieldSizing()) return;
      const el = textareaRef.current;
      if (!el) return;

      if (!input) {
        if (lastHeightRef.current !== 44) {
          el.style.height = "44px";
          lastHeightRef.current = 44;
        }
        if (el.style.overflowY !== "hidden") el.style.overflowY = "hidden";
        lastLenRef.current = 0;
        return;
      }

      const prevLen = lastLenRef.current;
      lastLenRef.current = input.length;

      if (lastHeightRef.current === 44 && input.length < 22 && !input.includes("\n")) {
        return;
      }

      const shrunk = input.length < prevLen;
      if (!shrunk && lastHeightRef.current >= 180) {
        return;
      }

      if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = 0;
        const target = textareaRef.current;
        if (!target) return;
        if (shrunk && lastHeightRef.current > 44) {
          target.style.height = "44px";
        }
        const sh = target.scrollHeight;
        const nextHeight = Math.min(Math.max(sh, 44), 180);
        if (nextHeight !== lastHeightRef.current || shrunk) {
          target.style.height = `${nextHeight}px`;
          lastHeightRef.current = nextHeight;
        }
        const nextOverflow = sh > 180 ? "auto" : "hidden";
        if (target.style.overflowY !== nextOverflow) {
          target.style.overflowY = nextOverflow;
        }
      });
    }, [input]);

    useEffect(() => {
      return () => {
        if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
      };
    }, []);

    const suggestedDevice = useMemo(
      // An emptied box clears the suggestion at once, without waiting for the debounce
      () => computeSuggestedDevice(input ? debouncedInput : "", devices, selectedDevice, isZh),
      [input, debouncedInput, devices, selectedDevice, isZh]
    );

    const totalAttachments = attachedImageCount + attachedFileCount;

    const handleSend = useCallback(() => {
      if (isUploadingAttachments) return;
      const trimmed = inputRef.current.trim();
      if (!trimmed && totalAttachments === 0) return;
      promptHistoryIdxRef.current = -1;
      promptDraftRef.current = "";
      applyValue("");
      onSendText(trimmed);
    }, [isUploadingAttachments, totalAttachments, applyValue, onSendText]);

    const handleChange = useCallback(
      (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        promptHistoryIdxRef.current = -1;
        applyValue(e.target.value);
      },
      [applyValue]
    );

    const handleKeyDown = useCallback(
      (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          handleSend();
          return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
          const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;
          if (!isMobileViewport) {
            e.preventDefault();
            handleSend();
            return;
          }
        }
        if (e.key === "ArrowUp") {
          const textarea = e.currentTarget;
          const isAtStart = textarea.selectionStart === 0 && textarea.selectionEnd === 0;
          if (isAtStart || !inputRef.current.trim()) {
            const userQuestions = (turnsRef.current || [])
              .filter((t) => t.role === "user" && t.content)
              .map((t) => t.content);
            if (userQuestions.length > 0) {
              e.preventDefault();
              if (promptHistoryIdxRef.current === -1) {
                promptDraftRef.current = inputRef.current;
              }
              const nextIdx =
                promptHistoryIdxRef.current === -1
                  ? userQuestions.length - 1
                  : Math.max(0, promptHistoryIdxRef.current - 1);
              promptHistoryIdxRef.current = nextIdx;
              applyValue(userQuestions[nextIdx]);
            }
          }
        } else if (e.key === "ArrowDown") {
          if (promptHistoryIdxRef.current !== -1) {
            e.preventDefault();
            const userQuestions = (turnsRef.current || [])
              .filter((t) => t.role === "user" && t.content)
              .map((t) => t.content);
            if (promptHistoryIdxRef.current < userQuestions.length - 1) {
              promptHistoryIdxRef.current += 1;
              applyValue(userQuestions[promptHistoryIdxRef.current]);
            } else {
              promptHistoryIdxRef.current = -1;
              applyValue(promptDraftRef.current);
            }
          }
        }
      },
      [handleSend, applyValue, turnsRef]
    );

    const canSend = !isUploadingAttachments && (input.trim().length > 0 || totalAttachments > 0);
    const sendIcon = isUploadingAttachments
      ? "refresh"
      : executionMode === "shell"
        ? "terminal"
        : selectedDevice === "ask_only"
          ? "search"
          : "arrow_up";

    return (
      <>
        <SuggestedDevicePill
          suggestedDevice={suggestedDevice}
          configLocked={configLocked}
          isZh={isZh}
          onSwitch={onDeviceSwitch}
        />

        {isReconnecting && (
          <div
            className="mb-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium animate-pulse"
            style={{
              background: "var(--aurora-warn-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-warn) 35%, transparent)",
              color: "var(--aurora-warn)",
            }}
          >
            <Icon name="refresh" size={11.5} className="animate-spin shrink-0" />
            <span>{isZh ? "正在恢复流式同步…" : "Reconnecting stream…"}</span>
          </div>
        )}

        {/* Hero input area at the top of the composer card */}
        <label className="block w-full min-w-0 cursor-text px-1 sm:px-1.5 pt-0.5 pb-1.5 box-border">
          <textarea
            ref={textareaRef}
            rows={2}
            className="ask-composer-textarea block w-full min-h-[44px] bg-transparent border-0 outline-none resize-none text-[14.5px] leading-[22px] text-[var(--aurora-fg1)] placeholder:text-[var(--aurora-fg4)]"
            aria-label={isZh ? "任务或问题" : "Task or question"}
            value={input}
            onChange={handleChange}
            onPaste={onPaste}
            onFocus={() => {
              const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;
              if (isMobileViewport) {
                onFocusMobileCollapse();
              }
              onWarmupAsk();
              if (isMobileViewport) {
                setTimeout(() => {
                  bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
                }, 120);
              }
            }}
            onKeyDown={handleKeyDown}
            placeholder={
              streaming
                ? isZh
                  ? (isNarrowViewport ? "随时追问…" : "随时输入追问（支持文字或截图），实时送达…")
                  : (isNarrowViewport ? "Follow up…" : "Follow up anytime (text or screenshots)…")
                : (isNarrowViewport && compactPlaceholderText ? compactPlaceholderText : placeholderText)
            }
            style={{
              minWidth: 0,
              width: "100%",
              minHeight: 44,
              maxHeight: 180,
              lineHeight: "22px",
              padding: 0,
              margin: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              color: "var(--aurora-fg1)",
              resize: "none",
              overflowY: "hidden",
              wordBreak: "break-word",
              fontSize: 14.5,
            }}
          />
        </label>

        {/* Single-row borderless ghost toolbar below the hero textarea */}
        <div
          data-ask-composer-toolbar="true"
          className="flex items-center justify-between gap-1.5 sm:gap-2 pt-1.5 border-t border-[var(--aurora-border)]/40 w-full min-w-0 box-border"
        >
          <div className="flex items-center min-w-0 flex-1 overflow-hidden">
            {toolbarLeftSlot}
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onOpenFilePicker}
              aria-label={isZh ? "上传附件（图片、音频、视频、文档等）" : "Attach files (images, audio, video, documents)"}
              className={`memento-touch-target relative flex items-center justify-center w-9 h-9 shrink-0 box-border rounded-full border transition-[background-color,border-color,color,transform] duration-150 cursor-pointer active:scale-95 ${
                totalAttachments > 0
                  ? "bg-[var(--aurora-chip)] border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] hover:bg-[var(--aurora-border)]"
                  : "bg-transparent border-transparent text-[var(--aurora-fg3)] hover:bg-[var(--aurora-chip)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              <Icon name="paperclip" size={16} />
              {totalAttachments > 0 && (
                <span
                  style={{
                    position: "absolute",
                    top: -1,
                    right: -1,
                    minWidth: 16,
                    height: 16,
                    padding: "0 4px",
                    borderRadius: 999,
                    background: "var(--aurora-send-bg, #181C28)",
                    color: "var(--aurora-send-fg, #FFFFFF)",
                    fontSize: 10,
                    fontWeight: 700,
                    lineHeight: "16px",
                    textAlign: "center",
                    fontVariantNumeric: "tabular-nums",
                    pointerEvents: "none",
                  }}
                >
                  {totalAttachments}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={onToggleVoice}
              aria-label={isRecordingVoice ? (isZh ? "停止倾听" : "Stop listening") : (isZh ? "语音输入" : "Voice input")}
              style={
                isRecordingVoice
                  ? {
                      background: "var(--aurora-danger-soft)",
                      border: "1px solid color-mix(in srgb, var(--aurora-danger) 50%, transparent)",
                      color: "var(--aurora-danger)",
                    }
                  : undefined
              }
              className={`memento-touch-target flex items-center justify-center w-9 h-9 shrink-0 box-border rounded-full border transition-[background-color,border-color,color,transform] duration-150 cursor-pointer active:scale-95 ${
                isRecordingVoice
                  ? "animate-pulse"
                  : "bg-transparent border-transparent text-[var(--aurora-fg3)] hover:bg-[var(--aurora-chip)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              <Icon name="microphone" size={16} />
            </button>

            {streaming && (
              <button
                type="button"
                onClick={() => {
                  triggerHaptic("light");
                  handleSend();
                }}
                disabled={!canSend}
                aria-label={isZh ? "追问" : "Follow up"}
                className={`memento-touch-target inline-flex items-center justify-center w-9 h-9 rounded-full shrink-0 transition-[background-color,border-color,color,opacity,transform,box-shadow] duration-150 ${
                  canSend
                    ? "border border-transparent bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] shadow-xs cursor-pointer active:scale-[0.94]"
                    : "border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg3)] opacity-85 cursor-not-allowed"
                }`}
              >
                <Icon name="arrow_up" size={16} strokeWidth={2.2} />
              </button>
            )}
            {streaming ? (
              <button
                type="button"
                onClick={() => {
                  triggerHaptic("medium");
                  onStop();
                }}
                aria-label={stopLabel}
                className="memento-touch-target inline-flex h-9 w-9 sm:w-auto px-0 sm:px-3 items-center justify-center gap-1.5 rounded-full font-semibold text-xs transition-[background-color,transform] duration-150 active:scale-[0.94] cursor-pointer shrink-0"
                style={{
                  background: "var(--aurora-danger-soft)",
                  border: "1px solid color-mix(in srgb, var(--aurora-danger) 38%, transparent)",
                  color: "var(--aurora-danger)",
                }}
              >
                <span className="w-2.5 h-2.5 rounded-[2px] bg-current shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">{stopLabel}</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="ask-send-btn"
                onClick={() => {
                  triggerHaptic("light");
                  handleSend();
                }}
                aria-label={isUploadingAttachments ? (isZh ? "上传中…" : "Uploading…") : sendLabel}
                disabled={!canSend}
                className={`memento-touch-target inline-flex items-center justify-center w-9 h-9 rounded-full shrink-0 border-0 transition-[background-color,opacity,transform,box-shadow] duration-150 ${
                  canSend
                    ? "bg-[var(--aurora-send-bg,#181C28)] hover:bg-[var(--aurora-send-bg-hover,#2A3042)] text-[var(--aurora-send-fg,#FFFFFF)] shadow-xs cursor-pointer active:scale-[0.94]"
                    : "bg-[var(--aurora-chip)] text-[var(--aurora-fg4)] opacity-70 cursor-not-allowed"
                }`}
              >
                <Icon
                  name={sendIcon}
                  size={16}
                  strokeWidth={2.2}
                  className={isUploadingAttachments ? "animate-spin" : undefined}
                />
              </button>
            )}
          </div>
        </div>
      </>
    );
  })
);
