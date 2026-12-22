"use client";

import type { ButtonHTMLAttributes, CSSProperties, InputHTMLAttributes, ReactNode } from "react";
import { Icon } from "./Icon";

/* ───────── Glass card ───────── */

interface GlassProps {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  padding?: number | string;
  radius?: number;
  hover?: boolean;
  onClick?: () => void;
  /** hex/rgba glow for hover shadow */
  accent?: string;
}

export function Glass({
  children, className, style, padding = 18, radius = 16, hover, onClick, accent,
}: GlassProps) {
  return (
    <div
      onClick={onClick}
      className={[
        "aurora-card",
        hover ? "aurora-card-hover" : "",
        onClick ? "cursor-pointer" : "",
        className ?? "",
      ].join(" ")}
      style={{
        padding,
        borderRadius: radius,
        ...(accent ? { ["--aurora-card-shadow-hover" as never]: `var(--aurora-rim-top), 0 12px 32px -12px ${accent}` } : {}),
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/* ───────── Chip ───────── */

interface ChipProps {
  children: ReactNode;
  tone?: "neutral" | "accent" | "success" | "warn" | "danger";
  icon?: Parameters<typeof Icon>[0]["name"];
  style?: CSSProperties;
  className?: string;
}

export function Chip({ children, tone = "neutral", icon, style, className }: ChipProps) {
  const toneStyle: CSSProperties = {
    neutral: {
      background: "var(--aurora-chip)",
      color: "var(--aurora-fg2)",
      border: "1px solid var(--aurora-border)",
    },
    accent: {
      background: "var(--aurora-accent-soft)",
      color: "var(--aurora-accent)",
      border: "1px solid var(--aurora-accent-border)",
    },
    success: {
      background: "var(--aurora-success-soft)",
      color: "var(--aurora-success)",
      border: "1px solid color-mix(in srgb, var(--aurora-success) 24%, transparent)",
    },
    warn: {
      background: "var(--aurora-warn-soft)",
      color: "var(--aurora-warn)",
      border: "1px solid color-mix(in srgb, var(--aurora-warn) 24%, transparent)",
    },
    danger: {
      background: "var(--aurora-danger-soft)",
      color: "var(--aurora-danger)",
      border: "1px solid color-mix(in srgb, var(--aurora-danger) 24%, transparent)",
    },
  }[tone];

  return (
    <span
      className={className}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: "3px 9px",
        fontSize: 11,
        fontWeight: 500,
        lineHeight: 1.35,
        borderRadius: 9999,
        letterSpacing: "-0.005em",
        fontVariantNumeric: "tabular-nums",
        ...toneStyle,
        ...style,
      }}
    >
      {icon && <Icon name={icon} size={11} />}
      {children}
    </span>
  );
}

/* ───────── Button ───────── */

interface BtnProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  children?: ReactNode;
  variant?: "primary" | "glass" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  icon?: Parameters<typeof Icon>[0]["name"];
  iconRight?: Parameters<typeof Icon>[0]["name"];
}

import { triggerHaptic } from "@/lib/haptics";

export function Btn({
  children, variant = "primary", size = "md", icon, iconRight, className = "", style, onClick, ...rest
}: BtnProps) {
  const sizeClass = size === "sm" ? "aurora-btn-sm" : size === "lg" ? "aurora-btn-lg" : "";
  const variantClass =
    variant === "glass" ? "aurora-btn-glass" :
    variant === "ghost" ? "aurora-btn-ghost" :
    variant === "danger" ? "aurora-btn-danger" : "";
  const iconSize = size === "sm" ? 13 : size === "lg" ? 16 : 14;

  return (
    <button
      {...rest}
      onClick={(e) => {
        triggerHaptic(variant === "danger" ? "medium" : "light");
        onClick?.(e);
      }}
      className={["aurora-btn", sizeClass, variantClass, className].filter(Boolean).join(" ")}
      style={style}
    >
      {icon && <Icon name={icon} size={iconSize} />}
      {children}
      {iconRight && <Icon name={iconRight} size={iconSize} />}
    </button>
  );
}

/* ───────── Input ───────── */

interface GhostInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  icon?: Parameters<typeof Icon>[0]["name"];
  wrapStyle?: CSSProperties;
  wrapClassName?: string;
  inputRef?: React.Ref<HTMLInputElement>;
}

export function GhostInput({ icon, wrapStyle, wrapClassName, className, style, inputRef, ...rest }: GhostInputProps) {
  return (
    <label className={["aurora-input", wrapClassName ?? ""].join(" ")} style={{ minWidth: 0, ...wrapStyle }}>
      {icon && <Icon name={icon} size={15} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />}
      <input ref={inputRef} {...rest} className={className} style={{ minWidth: 0, ...style }} />
    </label>
  );
}

/* ───────── Section heading (clean sentence-case) ───────── */

export function SectionLabel({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div
      style={{
        fontSize: 12.5,
        fontWeight: 600,
        color: "var(--aurora-fg3)",
        letterSpacing: "-0.005em",
        margin: "8px 2px 12px",
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/* ───────── Page top bar (big title + subtitle + right-slot) ───────── */

interface TopBarProps {
  title: ReactNode;
  subtitle?: ReactNode;
  right?: ReactNode;
  /** Keep the <h1> visible on <md mobile screens (for standalone/public/detail pages where Header lacks this specific title). */
  keepMobileTitle?: boolean;
}

export function TopBar({ title, subtitle, right, keepMobileTitle = false }: TopBarProps) {
  const hideEntireBarOnMobile = !keepMobileTitle && !subtitle && !right;
  return (
    <div
      className={[
        hideEntireBarOnMobile ? "hidden md:flex" : "flex",
        keepMobileTitle ? "pt-2 pb-[18px]" : "pt-0 pb-3 md:pt-2 md:pb-[18px]",
        "items-center justify-between gap-3 sm:gap-3.5 flex-wrap",
      ].join(" ")}
    >
      <div className={!keepMobileTitle && !subtitle ? "hidden md:block min-w-0 flex-1 basis-[200px]" : "min-w-0 flex-1 basis-[200px]"}>
        <h1
          className={keepMobileTitle ? "min-w-0" : "hidden md:block min-w-0"}
          style={{
            margin: 0,
            fontSize: "clamp(19px, 2.2vw, 24px)",
            fontWeight: 650,
            color: "var(--aurora-fg1)",
            letterSpacing: "-0.028em",
            lineHeight: 1.2,
          }}
        >
          {title}
        </h1>
        {subtitle && (
          <p
            className={keepMobileTitle ? "mt-1 mb-0 min-w-0 break-words" : "mt-0 md:mt-1 mb-0 min-w-0 break-words"}
            style={{
              fontSize: 13,
              color: "var(--aurora-fg3)",
              letterSpacing: "-0.005em",
            }}
          >
            {subtitle}
          </p>
        )}
      </div>
      {right && <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>{right}</div>}
    </div>
  );
}

/* ───────── StatCard (compact numeric card) ───────── */

export function StatCard({ label, value, sub }: { label: string; value: number | string; sub?: string }) {
  const num = typeof value === "number" ? value.toLocaleString() : value;
  return (
    <Glass
      padding="15px 17px"
      radius={14}
      style={{
        boxShadow: "var(--aurora-rim-top), var(--aurora-card-shadow)",
      }}
    >
      <p
        style={{
          fontSize: 12,
          color: "var(--aurora-fg3)",
          marginBottom: 8,
          fontWeight: 500,
          letterSpacing: "-0.005em",
          lineHeight: 1.3,
        }}
      >
        {label}
      </p>
      <p
        style={{
          fontSize: 26,
          fontWeight: 650,
          color: "var(--aurora-fg1)",
          letterSpacing: "-0.032em",
          lineHeight: 1.06,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {num}
      </p>
      {sub && (
        <p
          style={{
            fontSize: 12,
            color: "var(--aurora-fg4)",
            marginTop: 6,
            lineHeight: 1.35,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {sub}
        </p>
      )}
    </Glass>
  );
}

/* ───────── Theme toggle ───────── */

import { useTheme } from "@/lib/theme-context";

export function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={theme === "dark" ? "切换浅色主题" : "切换深色主题"}
      className="aurora-btn aurora-btn-sm aurora-btn-glass memento-theme-toggle"
      style={{
        width: 32,
        height: 32,
        padding: 0,
        color: "var(--aurora-fg2)",
      }}
    >
      <Icon name={theme === "dark" ? "sun" : "moon"} size={14} />
    </button>
  );
}

/** Skin picker — three-segment control */
export function SkinPicker() {
  const { skin, setSkin } = useTheme();
  const items: { id: "aurora" | "arc" | "baseline"; label: string }[] = [
    { id: "aurora", label: "Aurora" },
    { id: "arc", label: "Arc" },
    { id: "baseline", label: "Baseline" },
  ];
  return (
    <div className="memento-segmented-track">
      {items.map((it) => {
        const active = skin === it.id;
        return (
          <button
            key={it.id}
            type="button"
            aria-pressed={active}
            onClick={() => setSkin(it.id)}
            className="memento-segmented-pill"
          >
            {it.label}
          </button>
        );
      })}
    </div>
  );
}


/** A placeholder block while content loads: the page keeps its shape instead of a bare "加载中…" line. */
export function Skeleton({ width = "100%", height = 14, radius = 8, style }: { width?: number | string; height?: number | string; radius?: number; style?: CSSProperties }) {
  return <div className="aurora-skeleton" style={{ width, height, borderRadius: radius, ...style }} />;
}
