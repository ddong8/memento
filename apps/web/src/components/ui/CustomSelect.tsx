"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useSheetViewport } from "@/hooks/useSheetViewport";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { Icon } from "@/components/aurora/Icon";

export interface CustomSelectOption {
  value: string;
  label: string;
  sublabel?: string;
  group?: string;
  disabled?: boolean;
  /** Optional semantic dot indicator (e.g. online / offline / accent). */
  dot?: "online" | "offline" | "accent" | "warn";
}

interface CustomSelectProps {
  value: string;
  onChange: (value: string) => void;
  /** Optional callback fired right as the dropdown menu opens (e.g. on-demand session list refresh). */
  onOpen?: () => void;
  options: CustomSelectOption[];
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  menuTitle?: string;
  searchable?: boolean;
  maxWidthClass?: string;
  /** "inline": 透明嵌入工具栏；"field": 标准表单下拉框样式 */
  variant?: "inline" | "field";
  /** 仅在 variant="field" 时生效 */
  size?: "xs" | "sm" | "md";
}

const DOT_COLORS: Record<NonNullable<CustomSelectOption["dot"]>, string> = {
  online: "var(--aurora-success)",
  offline: "var(--aurora-fg4)",
  accent: "var(--aurora-accent)",
  warn: "var(--aurora-warn)",
};

export function CustomSelect({
  value,
  onChange,
  onOpen,
  options,
  placeholder = "请选择",
  ariaLabel,
  id,
  disabled = false,
  className = "",
  style,
  menuTitle,
  searchable = false,
  maxWidthClass,
  variant = "inline",
  size = "sm",
}: CustomSelectProps) {
  const effectiveMaxWidth = maxWidthClass ?? (variant === "field" ? "w-full max-w-none" : "max-w-[180px]");
  const fieldSizeClass =
    size === "xs"
      ? "px-2.5 py-1 text-[12px] rounded-lg"
      : size === "md"
      ? "px-3 py-2 text-[13.5px] rounded-xl"
      : "px-3 py-1.5 text-[12.5px] rounded-lg";
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [isMobile, setIsMobile] = useState(false);
  const sheet = useSheetViewport(open && isMobile);
  useMobileOverlay(open && isMobile);
  const [menuPos, setMenuPos] = useState<{ top?: number; bottom?: number; left: number; minWidth: number; openUp: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const selected = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.sublabel && o.sublabel.toLowerCase().includes(q)) ||
        (o.group && o.group.toLowerCase().includes(q))
    );
  }, [options, query]);

  const grouped = useMemo(() => {
    const groups: { name: string | null; items: CustomSelectOption[] }[] = [];
    const map = new Map<string | null, CustomSelectOption[]>();
    for (const item of filtered) {
      const key = item.group ?? null;
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
        groups.push({ name: key, items: list });
      }
      list.push(item);
    }
    return groups;
  }, [filtered]);

  const computePosition = useCallback(() => {
    if (typeof window === "undefined") return;
    const mobile = window.innerWidth < 640 || document.documentElement.classList.contains("memento-native-shell");
    setIsMobile(mobile);
    if (mobile) {
      setMenuPos(null);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const estimatedHeight = Math.min(320, options.length * 38 + (searchable ? 52 : 16));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const minWidth = Math.max(rect.width, 200);
    const maxLeft = Math.max(12, window.innerWidth - Math.max(minWidth, 260) - 12);
    const left = Math.min(Math.max(12, rect.left), maxLeft);
    if (openUp) {
      const bottom = Math.max(12, window.innerHeight - rect.top + 6);
      setMenuPos({ bottom, left, minWidth, openUp: true });
    } else {
      const top = Math.min(window.innerHeight - 12, rect.bottom + 6);
      setMenuPos({ top, left, minWidth, openUp: false });
    }
  }, [options.length, searchable]);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  const toggleOpen = () => {
    if (disabled) return;
    if (open) {
      closeMenu();
    } else {
      setQuery("");
      computePosition();
      setOpen(true);
      onOpen?.();
    }
  };

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    window.addEventListener("resize", computePosition);
    window.addEventListener("scroll", computePosition, true);
    return () => {
      window.removeEventListener("resize", computePosition);
      window.removeEventListener("scroll", computePosition, true);
    };
  }, [open, computePosition]);

  useEffect(() => {
    if (!open) return;
    if (searchable) {
      window.setTimeout(() => searchRef.current?.focus(), 30);
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu();
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, searchable, closeMenu]);

  const handleSelect = (opt: CustomSelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    closeMenu();
  };

  const listContent = (
    <div className="min-h-0 overflow-y-auto overscroll-contain py-1.5" style={{ maxHeight: isMobile ? "55dvh" : "280px" }}>
      {grouped.length === 0 ? (
        <div className="px-3.5 py-6 text-center text-[12.5px]" style={{ color: "var(--aurora-fg4)" }}>
          无匹配选项
        </div>
      ) : (
        grouped.map((g, gi) => (
          <div key={g.name ?? `g-${gi}`} className={gi > 0 ? "mt-1.5 pt-1.5 border-t" : ""} style={{ borderColor: "var(--aurora-border)" }}>
            {g.name && (
              <div className="px-3 py-1 text-[10.5px] font-semibold tracking-wide uppercase" style={{ color: "var(--aurora-fg4)" }}>
                {g.name}
              </div>
            )}
            <div className="flex flex-col gap-0.5">
              {g.items.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={`${opt.group ?? ""}:${opt.value}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    onClick={() => handleSelect(opt)}
                    className={`w-[calc(100%-8px)] mx-1 flex items-center gap-2 px-2.5 py-2 sm:py-1.5 rounded-lg text-left text-[13px] active:scale-[0.985] transition-[background-color,color,transform] duration-150 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      isSelected
                        ? "bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]"
                        : "text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                    }`}
                  >
                    {opt.dot && (
                      <span
                        className="h-2 w-2 rounded-full shrink-0"
                        style={{ background: DOT_COLORS[opt.dot] }}
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate ${isSelected ? "font-semibold" : "font-medium"}`}>{opt.label}</span>
                      {opt.sublabel && (
                        <span className="block truncate text-[11px] tabular-nums" style={{ color: "var(--aurora-fg4)" }}>
                          {opt.sublabel}
                        </span>
                      )}
                    </span>
                    {isSelected && (
                      <span
                        className="ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full"
                        style={{ background: "var(--aurora-accent-soft)", color: "var(--aurora-accent)" }}
                      >
                        <Icon name="check" size={11} strokeWidth={2.4} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))
      )}
    </div>
  );

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={toggleOpen}
        className={`memento-touch-target inline-flex items-center justify-between gap-1.5 text-left min-w-0 focus-visible:outline-2 focus-visible:outline-[var(--aurora-accent)] focus-visible:outline-offset-2 transition-[background-color,border-color,color,box-shadow] duration-150 disabled:opacity-50 ${
          variant === "field" ? `border ${fieldSizeClass}` : "bg-transparent"
        } ${effectiveMaxWidth} ${className}`}
        style={
          variant === "field"
            ? {
                background: "var(--aurora-surface-mute)",
                borderColor: open ? "var(--aurora-accent)" : "var(--aurora-border)",
                boxShadow: open ? "var(--aurora-inset-shadow), 0 0 0 3px var(--aurora-accent-soft)" : "var(--aurora-inset-shadow)",
                color: selected ? "var(--aurora-fg1)" : "var(--aurora-fg4)",
                ...style,
              }
            : { color: "var(--aurora-fg1)", ...style }
        }
      >
        {selected?.dot && (
          <span
            className="h-1.5 w-1.5 rounded-full shrink-0"
            style={{ background: DOT_COLORS[selected.dot] }}
          />
        )}
        <span className="truncate flex-1 min-w-0">{selected ? selected.label : placeholder}</span>
        <Icon name="chevron_down" size={12} className={`shrink-0 opacity-60 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          isMobile ? (
            <div
              ref={sheet}
              className="memento-sheet-viewport memento-backdrop-scrim memento-fade-in fixed inset-0 z-[1150] flex items-end sm:items-center justify-center bg-black/45 app-region-no-drag"
              onClick={closeMenu}
            >
              <div
                ref={menuRef}
                role="listbox"
                aria-label={ariaLabel || menuTitle}
                data-sheet-panel
                className="memento-popover-solid memento-pop-in flex max-h-full w-full flex-col sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-[var(--aurora-border-strong)] overflow-hidden"
                style={{
                  background: "var(--aurora-surface-solid)",
                  color: "var(--aurora-fg1)",
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex shrink-0 justify-center pt-2.5 pb-1 sm:hidden">
                  <div className="h-1 w-9 rounded-full" style={{ background: "var(--aurora-border-strong)" }} />
                </div>
                <div
                  className="flex shrink-0 items-center justify-between px-4 py-2 border-b"
                  style={{ borderColor: "var(--aurora-border)" }}
                >
                  <span className="text-[14px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
                    {menuTitle || ariaLabel || placeholder}
                  </span>
                  <button
                    type="button"
                    onClick={closeMenu}
                    aria-label="关闭"
                    className="memento-touch-target flex h-9 w-9 -mr-1.5 items-center justify-center rounded-lg hover:bg-[var(--aurora-chip)] hover:text-[var(--aurora-fg1)] transition-colors cursor-pointer"
                    style={{ color: "var(--aurora-fg3)" }}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
                {searchable && (
                  <div className="px-3 py-2 border-b" style={{ borderColor: "var(--aurora-border)" }}>
                    <div
                      className="flex items-center gap-2 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] px-2.5 shadow-[var(--aurora-inset-shadow)] focus-within:border-[var(--aurora-accent)] focus-within:shadow-[var(--aurora-inset-shadow),0_0_0_2px_var(--aurora-accent-soft)] transition-[border-color,box-shadow] duration-150"
                    >
                      <Icon name="search" size={14} className="shrink-0 text-[var(--aurora-fg4)]" />
                      <input
                        ref={searchRef}
                        type="text"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="搜索选项..."
                        className="w-full bg-transparent py-2 text-[16px] outline-none placeholder:text-[var(--aurora-fg4)]"
                        style={{ color: "var(--aurora-fg1)" }}
                      />
                    </div>
                  </div>
                )}
                {listContent}
              </div>
            </div>
          ) : menuPos ? (
            <div
              ref={menuRef}
              role="listbox"
              aria-label={ariaLabel || menuTitle}
              className="memento-popover-solid memento-pop-in fixed z-[1150] rounded-xl border border-[var(--aurora-border-strong)] overflow-hidden app-region-no-drag"
              style={{
                top: menuPos.top,
                bottom: menuPos.bottom,
                left: menuPos.left,
                minWidth: menuPos.minWidth,
                maxWidth: 320,
                transformOrigin: menuPos.openUp ? "bottom left" : "top left",
                background: "var(--aurora-surface-solid)",
                color: "var(--aurora-fg1)",
              }}
            >
              {searchable && (
                <div className="p-2 border-b" style={{ borderColor: "var(--aurora-border)" }}>
                  <div
                    className="flex items-center gap-1.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] px-2.5 shadow-[var(--aurora-inset-shadow)] focus-within:border-[var(--aurora-accent)] focus-within:shadow-[var(--aurora-inset-shadow),0_0_0_2px_var(--aurora-accent-soft)] transition-[border-color,box-shadow] duration-150"
                  >
                    <Icon name="search" size={13} className="shrink-0 text-[var(--aurora-fg4)]" />
                    <input
                      ref={searchRef}
                      type="text"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索..."
                      className="w-full bg-transparent py-1.5 text-[12.5px] outline-none placeholder:text-[var(--aurora-fg4)]"
                      style={{ color: "var(--aurora-fg1)" }}
                    />
                  </div>
                </div>
              )}
              {listContent}
            </div>
          ) : null,
          document.body
        )}
    </>
  );
}
