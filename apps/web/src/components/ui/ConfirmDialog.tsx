"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSheetViewport } from "@/hooks/useSheetViewport";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { Icon } from "@/components/aurora/Icon";

export interface ConfirmDialogOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
}

export interface AlertDialogOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  tone?: "default" | "danger";
}

export interface PromptDialogOptions {
  title?: string;
  message?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

type DialogRequest =
  | {
      kind: "confirm";
      options: ConfirmDialogOptions;
      resolve: (ok: boolean) => void;
    }
  | {
      kind: "alert";
      options: AlertDialogOptions;
      resolve: () => void;
    }
  | {
      kind: "prompt";
      options: PromptDialogOptions;
      resolve: (value: string | null) => void;
    };

type Listener = (req: DialogRequest | null) => void;

const queue: DialogRequest[] = [];
let active: DialogRequest | null = null;
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) {
    listener(active);
  }
}

function enqueue(req: DialogRequest) {
  if (!active) {
    active = req;
    emit();
  } else {
    queue.push(req);
  }
}

function advance() {
  active = queue.shift() ?? null;
  emit();
}

export function confirmDialog(options: ConfirmDialogOptions | string): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  const normalized: ConfirmDialogOptions = typeof options === "string" ? { message: options } : options;
  return new Promise<boolean>((resolve) => {
    enqueue({ kind: "confirm", options: normalized, resolve });
  });
}

export function alertDialog(options: AlertDialogOptions | string): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  const normalized: AlertDialogOptions = typeof options === "string" ? { message: options } : options;
  return new Promise<void>((resolve) => {
    enqueue({ kind: "alert", options: normalized, resolve });
  });
}

export function promptDialog(options: PromptDialogOptions | string): Promise<string | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  const normalized: PromptDialogOptions = typeof options === "string" ? { message: options } : options;
  return new Promise<string | null>((resolve) => {
    enqueue({ kind: "prompt", options: normalized, resolve });
  });
}

export function GlobalDialogHost() {
  const [req, setReq] = useState<DialogRequest | null>(active);
  const sheet = useSheetViewport(!!req);
  const dialogRef = useRef<HTMLDivElement>(null);
  useMobileOverlay(Boolean(req));
  useDialogFocusTrap(dialogRef, Boolean(req));
  const [inputVal, setInputVal] = useState("");
  const inputValRef = useRef("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const listener: Listener = (next) => {
      setReq(next);
      if (next?.kind === "prompt") {
        const initialVal = next.options.defaultValue ?? "";
        inputValRef.current = initialVal;
        setInputVal(initialVal);
      }
    };
    listeners.add(listener);
    if (active) {
      listener(active);
    }
    return () => {
      listeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!req) return;
    const timer = window.setTimeout(() => {
      if (req.kind === "prompt") {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else {
        confirmBtnRef.current?.focus();
      }
    }, 20);
    return () => window.clearTimeout(timer);
  }, [req]);

  const handleDismiss = useCallback(() => {
    if (!req) return;
    const current = req;
    advance();
    if (current.kind === "confirm") current.resolve(false);
    else if (current.kind === "prompt") current.resolve(null);
    else current.resolve();
  }, [req]);

  const handleConfirm = useCallback(() => {
    if (!req) return;
    const current = req;
    advance();
    if (current.kind === "confirm") current.resolve(true);
    else if (current.kind === "prompt") current.resolve(inputValRef.current);
    else current.resolve();
  }, [req]);

  useEffect(() => {
    if (!req) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        handleDismiss();
      } else if (e.key === "Enter" && req.kind === "prompt") {
        e.preventDefault();
        handleConfirm();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [req, handleDismiss, handleConfirm]);

  if (!req || typeof document === "undefined") return null;

  const tone = req.kind === "prompt" ? "default" : req.options.tone ?? "default";
  const defaultTitle =
    req.kind === "confirm" ? "请确认操作" : req.kind === "prompt" ? "请输入内容" : "提示";
  const title = req.options.title || defaultTitle;
  const confirmLabel =
    req.options.confirmLabel || (req.kind === "confirm" ? "确认" : req.kind === "prompt" ? "确定" : "知道了");
  const cancelLabel = req.kind !== "alert" ? req.options.cancelLabel || "取消" : undefined;

  return createPortal(
    <div
      ref={sheet}
      className="memento-sheet-viewport fixed inset-0 z-[1200] flex items-end sm:items-center justify-center app-region-no-drag"
      style={{ background: "rgba(11, 10, 18, 0.56)", backdropFilter: "blur(6px)" }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="memento-global-dialog-title"
      onClick={handleDismiss}
    >
      <div
        ref={dialogRef}
        data-sheet-panel
        className="w-full max-h-full sm:max-w-[420px] rounded-t-2xl sm:rounded-2xl border shadow-2xl overflow-y-auto overscroll-contain"
        style={{
          background: "var(--aurora-surface-solid)",
          borderColor: "var(--aurora-border-strong)",
          color: "var(--aurora-fg1)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sm:hidden flex justify-center pt-2.5 pb-0.5">
          <div
            className="h-1 w-9 rounded-full"
            style={{ background: "var(--aurora-border-strong)" }}
          />
        </div>

        <div className="px-5 pt-4 pb-5 sm:p-5">
          <div className="flex items-start gap-3">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
              style={{
                background: tone === "danger" ? "var(--aurora-danger-soft)" : "var(--aurora-accent-soft)",
                color: tone === "danger" ? "var(--aurora-danger)" : "var(--aurora-accent)",
              }}
            >
              <Icon name={tone === "danger" ? "alert" : "info"} size={18} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <h3
                  id="memento-global-dialog-title"
                  className="text-[15px] font-semibold leading-snug"
                  style={{ color: "var(--aurora-fg1)" }}
                >
                  {title}
                </h3>
                <button
                  type="button"
                  onClick={handleDismiss}
                  aria-label="关闭"
                  className="flex h-9 w-9 -mr-2 -mt-1.5 items-center justify-center rounded-lg transition-colors"
                  style={{ color: "var(--aurora-fg3)" }}
                >
                  <Icon name="close" size={16} />
                </button>
              </div>
              {req.options.message && (
                <p
                  className="mt-1.5 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words"
                  style={{ color: "var(--aurora-fg2)" }}
                >
                  {req.options.message}
                </p>
              )}
            </div>
          </div>

          {req.kind === "prompt" && (
            <div className="mt-4">
              <input
                ref={inputRef}
                type="text"
                value={inputVal}
                onChange={(e) => {
                  inputValRef.current = e.target.value;
                  setInputVal(e.target.value);
                }}
                placeholder={req.options.placeholder}
                className="w-full rounded-xl border px-3.5 py-2.5 text-[14px] outline-none transition-colors"
                style={{
                  background: "var(--aurora-surface-mute)",
                  borderColor: "var(--aurora-border-strong)",
                  color: "var(--aurora-fg1)",
                }}
              />
            </div>
          )}

          <div className="mt-5 flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
            {cancelLabel && (
              <button
                type="button"
                onClick={handleDismiss}
                className="aurora-btn aurora-btn-glass justify-center min-h-[40px] sm:min-h-[36px] text-[13.5px]"
              >
                {cancelLabel}
              </button>
            )}
            <button
              ref={confirmBtnRef}
              type="button"
              onClick={handleConfirm}
              className={`aurora-btn justify-center min-h-[40px] sm:min-h-[36px] text-[13.5px] ${
                tone === "danger" ? "aurora-btn-danger" : ""
              }`}
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
