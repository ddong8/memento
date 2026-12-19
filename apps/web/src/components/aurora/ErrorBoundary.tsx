"use client";

import React, { Component, type ErrorInfo, type ReactNode, useContext } from "react";
import { I18nContext } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { logWebDiag } from "@/lib/diag-log";

export type ErrorBoundaryVariant = "page" | "card" | "inline";

export interface ErrorFallbackViewProps {
  error: Error | null;
  onRetry?: () => void;
  onGoHome?: () => void;
  title?: string;
  description?: string;
  label?: string;
  variant?: ErrorBoundaryVariant;
  className?: string;
}

function resolveIsEn(ctxLocale?: string): boolean {
  if (ctxLocale) return ctxLocale === "en-US";
  if (typeof document !== "undefined") {
    const lang = (document.documentElement?.lang || "").toLowerCase();
    if (lang.startsWith("en")) return true;
    if (lang.startsWith("zh")) return false;
  }
  if (typeof window !== "undefined") {
    try {
      const saved = localStorage.getItem("dr_locale");
      if (saved === "en-US") return true;
      if (saved === "zh-CN") return false;
    } catch (err) {
      logWebDiag("ErrorBoundary:resolveIsEn", err);
    }
  }
  return false;
}

export function ErrorFallbackView({
  error,
  onRetry,
  onGoHome,
  title,
  description,
  label,
  variant = "card",
  className = "",
}: ErrorFallbackViewProps) {
  const i18n = useContext(I18nContext);
  const isEn = resolveIsEn(i18n?.locale);

  const defaultTitle =
    variant === "inline"
      ? isEn
        ? "Content failed to render"
        : "内容渲染异常"
      : label
        ? isEn
          ? `${label} encountered an error`
          : `${label} 出现异常`
        : isEn
          ? "Something went wrong"
          : "页面出现异常";

  const defaultDesc =
    variant === "inline"
      ? isEn
        ? "This block encountered a rendering error. Retry without losing the rest of the page."
        : "该区域渲染时出现问题，可点击重试恢复，不影响其他内容。"
      : isEn
        ? "An unexpected error interrupted this view. You can retry directly or return home."
        : "当前视图渲染时遇到意外错误，你可以一键重试恢复或返回首页。";

  const retryLabel = isEn ? "Retry" : "重试";
  const reloadLabel = isEn ? "Reload page" : "刷新页面";
  const homeLabel = isEn ? "Go Home" : "返回首页";
  const detailLabel = isEn ? "Error details" : "错误详情";

  const errMsg = error?.message?.trim() || "";

  if (variant === "inline") {
    return (
      <div
        role="alert"
        data-testid="error-boundary-fallback"
        className={`flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-3.5 py-2.5 text-xs text-[var(--aurora-fg2)] ${className}`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)]">
            <Icon name="alert_circle" size={14} />
          </span>
          <div className="min-w-0">
            <div className="font-medium text-[var(--aurora-fg1)]">{title || defaultTitle}</div>
            {errMsg ? (
              <div className="truncate font-mono text-[11px] text-[var(--aurora-fg3)]">{errMsg}</div>
            ) : (
              <div className="text-[11px] text-[var(--aurora-fg3)]">{description || defaultDesc}</div>
            )}
          </div>
        </div>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            data-cursor="pointer"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--aurora-border-strong)] bg-[var(--aurora-chip)] px-2.5 py-1 text-xs font-medium text-[var(--aurora-fg1)] transition-colors hover:border-[var(--aurora-accent)] hover:text-[var(--aurora-accent)]"
          >
            <Icon name="refresh" size={12} />
            <span>{retryLabel}</span>
          </button>
        )}
      </div>
    );
  }

  const isPage = variant === "page";

  return (
    <div
      role="alert"
      data-testid="error-boundary-fallback"
      className={`flex w-full items-center justify-center ${isPage ? "min-h-[55dvh] px-4 py-10" : "p-4"} ${className}`}
    >
      <div className="w-full max-w-md rounded-2xl border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)] p-6 shadow-sm">
        <div className="flex items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)]">
            <Icon name="alert_circle" size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="m-0 text-base font-semibold tracking-tight text-[var(--aurora-fg1)]">
              {title || defaultTitle}
            </h2>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--aurora-fg3)]">
              {description || defaultDesc}
            </p>
          </div>
        </div>

        {errMsg && (
          <details className="mt-4 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] px-3 py-2 text-xs text-[var(--aurora-fg3)]">
            <summary className="cursor-pointer select-none font-medium text-[var(--aurora-fg2)]">
              {detailLabel}
            </summary>
            <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-[var(--aurora-fg2)]">
              {errMsg}
            </pre>
          </details>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-2.5">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              data-cursor="pointer"
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--aurora-accent)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90"
            >
              <Icon name="refresh" size={14} />
              <span>{retryLabel}</span>
            </button>
          )}
          {isPage && (
            <button
              type="button"
              onClick={() => {
                if (onGoHome) onGoHome();
                else if (typeof window !== "undefined") {
                  window.location.assign(new URL("/ask", window.location.origin).toString());
                }
              }}
              data-cursor="pointer"
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--aurora-border-strong)] bg-[var(--aurora-chip)] px-3.5 py-2 text-sm font-medium text-[var(--aurora-fg1)] transition-colors hover:border-[var(--aurora-accent)]"
            >
              <Icon name="home" size={14} />
              <span>{homeLabel}</span>
            </button>
          )}
          {isPage && !onRetry && (
            <button
              type="button"
              onClick={() => {
                if (typeof window !== "undefined") window.location.reload();
              }}
              data-cursor="pointer"
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--aurora-accent)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90"
            >
              <Icon name="refresh" size={14} />
              <span>{reloadLabel}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode | ((args: { error: Error; reset: () => void }) => ReactNode);
  variant?: ErrorBoundaryVariant;
  label?: string;
  title?: string;
  description?: string;
  resetKey?: string | number | null;
  onError?: (error: Error, info: ErrorInfo) => void;
  onReset?: () => void;
  className?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
    if (process.env.NODE_ENV !== "test") {
      console.error("[ErrorBoundary]", this.props.label || "view", error, info.componentStack);
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  reset = (): void => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error) {
      if (typeof this.props.fallback === "function") {
        return this.props.fallback({ error, reset: this.reset });
      }
      if (this.props.fallback !== undefined) {
        return this.props.fallback;
      }
      return (
        <ErrorFallbackView
          error={error}
          onRetry={this.reset}
          variant={this.props.variant ?? "card"}
          label={this.props.label}
          title={this.props.title}
          description={this.props.description}
          className={this.props.className}
        />
      );
    }
    return this.props.children;
  }
}

export default ErrorBoundary;
