"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createPortal } from "react-dom";
import { useAuth } from "@/lib/auth-context";
import { useI18n, type Locale } from "@/lib/i18n";
import { LOCALE_META, SUPPORTED_LOCALES } from "@/lib/i18n/loader";
import { useTheme, type Skin } from "@/lib/theme-context";
import { Icon } from "@/components/aurora/Icon";
import { useIsDesktopApp } from "@/hooks/useClientEnv";
import { openServerSwitchModal } from "@/lib/api-client";
import { openMobileConnect, useStandaloneMobileConnect } from "@/components/server/mobile-connect-trigger";
import { roleLabel } from "@/lib/role-label";

export { roleLabel };

type IconName = Parameters<typeof Icon>[0]["name"];

interface UserMenuProps {
  variant?: "sidebar" | "header";
  collapsed?: boolean;
  onNavClick?: () => void;
}

/**
 * User Identity Card & Menu.
 * - In 'sidebar' mode: Renders a sleek full-width profile card with avatar, name, role and dropup menu.
 * - In 'header' mode: Renders a compact circular avatar button with dropdown menu.
 */
export function UserMenu({ variant = "sidebar", collapsed = false, onNavClick }: UserMenuProps) {
  const { user, logout } = useAuth();
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme, toggleTheme, skin, setSkin, glass, setGlass } = useTheme();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const isDesktop = useIsDesktopApp();
  const [hovered, setHovered] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<Element | null>(null);
  // Desktop on its own built-in server: the phone has to pair with this computer, so the QR is one click away.
  const standalone = useStandaloneMobileConnect(open && isDesktop);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  const handleItemClick = () => {
    setOpen(false);
    onNavClick?.();
  };

  // The desktop app showed this as a system menu (317a187c): 20-odd plain rows with greyed headings
  // for language and skin, which can't be styled. Every client now opens the same panel.
  const toggleMenu = (el: Element) => {
    setAnchor(el);
    setOpen((v) => !v);
  };

  if (!user) {
    if (variant === "sidebar") {
      return (
        <Link
          href="/auth/login"
          onClick={onNavClick}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "8px 12px",
            borderRadius: 12,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            color: "var(--aurora-accent)",
            fontSize: 13,
            fontWeight: 500,
            textDecoration: "none",
            transition: "background-color 150ms ease, border-color 150ms ease, color 150ms ease",
          }}
        >
          <Icon name="user" size={16} />
          <span>{t.login || "登录账号"}</span>
        </Link>
      );
    }
    return (
      <Link
        href="/auth/login"
        style={{ fontSize: 13, color: "var(--aurora-accent)", fontWeight: 500, letterSpacing: "-0.01em" }}
      >
        {t.login}
      </Link>
    );
  }

  const initial = (user.name || user.email)[0]?.toUpperCase() || "?";
  const displayName = user.name || user.email;
  const isAdmin = user.role === "admin" || user.role === "owner";
  const isProfileActive = pathname === "/profile" || pathname.startsWith("/profile");

  return (
    <div ref={ref} style={{ position: "relative", width: variant === "sidebar" ? "100%" : "auto" }}>
      {variant === "sidebar" ? (
        /* Sidebar User Card Trigger */
        <button
          type="button"
          onClick={(e) => toggleMenu(e.currentTarget)}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          aria-label={t.profile.title}
          aria-expanded={open}
          aria-haspopup="menu"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: collapsed ? "center" : "flex-start",
            gap: 10,
            width: "100%",
            padding: collapsed ? "7px 0" : "7px 10px",
            borderRadius: 12,
            background: open
              ? "var(--aurora-chip)"
              : isProfileActive
              ? "var(--aurora-nav-active-bg)"
              : hovered
              ? "var(--aurora-chip)"
              : "transparent",
            border: open
              ? "1px solid var(--aurora-border-strong)"
              : isProfileActive
              ? "1px solid var(--aurora-border)"
              : "1px solid transparent",
            color: isProfileActive ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg1)",
            cursor: "pointer",
            textAlign: "left",
            transition: "background-color 150ms ease, border-color 150ms ease, color 150ms ease",
            outline: "none",
          }}
        >
          {/* Avatar with Online Indicator */}
          <div style={{ position: "relative", flexShrink: 0 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 9999,
                overflow: "hidden",
                background: "var(--aurora-avatar-bg)",
                color: "var(--aurora-avatar-fg)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 13,
                fontWeight: 600,
                border: "1px solid var(--aurora-border)",
                boxShadow: "0 2px 8px -2px rgba(0,0,0,0.15)",
              }}
            >
              {user.avatar_url ? (
                <img
                  src={user.avatar_url}
                  alt={displayName}
                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                />
              ) : (
                initial
              )}
            </div>
            <span
              aria-hidden="true"
              style={{
                position: "absolute",
                bottom: -1,
                right: -1,
                width: 8,
                height: 8,
                borderRadius: 9999,
                background: "var(--aurora-success)",
                border: "2px solid var(--aurora-sidebar)",
              }}
            />
          </div>

          {/* User Details */}
          {!collapsed && (
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: 12.5,
                  fontWeight: 600,
                  color: isProfileActive ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg1)",
                  letterSpacing: "-0.01em",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  lineHeight: 1.3,
                }}
              >
                {displayName}
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                  marginTop: 2,
                }}
              >
                <span
                  style={{
                    fontSize: 10,
                    color: "var(--aurora-fg4)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: 90,
                  }}
                >
                  {user.email || user.role}
                </span>
                <span
                  style={{
                    fontSize: 9,
                    lineHeight: 1,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: "var(--aurora-chip)",
                    color: "var(--aurora-fg3)",
                    border: "1px solid var(--aurora-border)",
                    fontWeight: 500,
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  {roleLabel(user.role)}
                </span>
              </div>
            </div>
          )}

          {/* Action icon (settings / chevron) */}
          {!collapsed && (
            <div
              style={{
                color: "var(--aurora-fg4)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transform: open ? "rotate(180deg)" : "rotate(0deg)",
                transition: "transform .2s ease",
              }}
            >
              <Icon name="chevron_up" size={14} />
            </div>
          )}
        </button>
      ) : (
        /* Header Compact Avatar Trigger */
        <button
          type="button"
          onClick={(e) => toggleMenu(e.currentTarget)}
          aria-label={t.profile.title}
          aria-expanded={open}
          aria-haspopup="menu"
          style={{
            width: 32,
            height: 32,
            borderRadius: 9999,
            overflow: "hidden",
            background: "var(--aurora-avatar-bg)",
            color: "var(--aurora-avatar-fg)",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 13,
            fontWeight: 600,
            cursor: "pointer",
            border: "1px solid var(--aurora-border)",
            padding: 0,
            boxShadow: open
              ? "0 0 0 2px color-mix(in srgb, var(--aurora-accent) 40%, transparent)"
              : "none",
            transition: "box-shadow .15s",
          }}
        >
          {user.avatar_url ? (
            <img
              src={user.avatar_url}
              alt={displayName}
              style={{ width: "100%", height: "100%", objectFit: "cover" }}
            />
          ) : (
            initial
          )}
        </button>
      )}

      {open && (
        <UserMenuPanel
          anchor={anchor}
          variant={variant}
          collapsed={collapsed}
          panelRef={panelRef}
          user={user}
          displayName={displayName}
          initial={initial}
          isAdmin={isAdmin}
          isDesktop={isDesktop}
          onNav={handleItemClick}
          onServer={() => {
            setOpen(false);
            openServerSwitchModal();
          }}
          onMobileConnect={
            standalone
              ? () => {
                  setOpen(false);
                  openMobileConnect();
                }
              : undefined
          }
          onLogout={() => {
            setOpen(false);
            logout();
          }}
          lang={{ value: locale, options: SUPPORTED_LOCALES.map((l) => ({ id: l, label: LOCALE_META[l].label })), onChange: (v) => setLocale(v as Locale) }}
          appearance={{
            value: theme || "light",
            options: THEME_OPTIONS,
            onChange: (v) => {
              if (typeof setTheme === "function") setTheme(v as "light" | "dark");
              else if (v !== theme && typeof toggleTheme === "function") toggleTheme();
            },
          }}
          look={{ value: skin, options: SKINS, onChange: (v) => setSkin(v as Skin) }}
          glass={{ value: glass ? "on" : "off", options: GLASS_OPTIONS, onChange: (v) => setGlass(v === "on") }}
          labels={{
            settings: t.profile.title || "个人设置",
            devices: t.profile.tabs?.devices || "我的设备",
            health: t.profile.tabs?.health || "系统健康",
            collector: t.profile.tabs?.collector || "本机采集",
            admin: t.nav.admin || "管理后台",
            server: t.serverSwitch?.title || "切换服务器",
            logout: t.profile.logout,
          }}
        />
      )}
    </div>
  );
}

/** Roles in plain words: "owner" read as an untranslated leftover. */
const THEME_OPTIONS: { id: "light" | "dark"; label: string }[] = [
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

interface SegmentOption {
  id: string;
  label: string;
  dot?: string;
}

const SKINS: { id: Skin; label: string; dot: string }[] = [
  { id: "aurora", label: "现代", dot: "#0071E3" },
  { id: "arc", label: "纸感", dot: "#C85103" },
  { id: "baseline", label: "经典", dot: "#047857" },
];

const GLASS_OPTIONS: { id: string; label: string }[] = [
  { id: "on", label: "开启" },
  { id: "off", label: "关闭" },
];

/** A setting picked in place: its name, then a precision recessed segmented control. */
function SegmentRow({ label, value, options, onChange }: { label: string; value: string; options: SegmentOption[]; onChange: (id: string) => void }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
      <span style={{ fontSize: 12, color: "var(--aurora-fg2)", fontWeight: 500 }}>{label}</span>
      <div
        className="memento-segmented-track"
        style={{
          padding: 2,
          borderRadius: 9,
          boxShadow: "var(--aurora-inset-shadow)",
        }}
      >
        {options.map((o) => {
          const active = o.id === value;
          return (
            <button
              key={o.id}
              type="button"
              aria-pressed={active}
              data-active={active ? "true" : undefined}
              onClick={() => onChange(o.id)}
              className="memento-segmented-pill active:scale-[0.98]"
              style={{
                padding: o.dot ? "3px 8px" : "3px 9px",
                fontSize: 11.5,
                borderRadius: 7,
                gap: o.dot ? 4.5 : 5,
              }}
            >
              {o.dot && (
                <span
                  aria-hidden="true"
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 9999,
                    background: o.dot,
                    flexShrink: 0,
                    boxShadow: "inset 0 0 0 0.5px rgba(0, 0, 0, 0.16)",
                  }}
                />
              )}
              <span>{o.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface Segment {
  value: string;
  options: SegmentOption[];
  onChange: (id: string) => void;
}

const PANEL_WIDTH = 288;
const GAP = 8;

/** Where the panel goes: above the sidebar card (beside it when the sidebar is collapsed), below the header avatar. */
export function panelPosition(
  r: { left: number; right: number; top: number; bottom: number },
  variant: "sidebar" | "header",
  collapsed: boolean,
  vw: number,
  vh: number,
): React.CSSProperties {
  const width = Math.min(PANEL_WIDTH, vw - GAP * 2);
  const clampLeft = (x: number) => Math.max(GAP, Math.min(x, vw - width - GAP));
  if (variant === "header") return { top: r.bottom + GAP, left: clampLeft(r.right - width), width };
  if (collapsed) return { bottom: Math.max(GAP, vh - r.bottom), left: clampLeft(r.right + GAP), width };
  return { bottom: vh - r.top + GAP, left: clampLeft(r.left), width };
}

function Avatar({ url, name, initial, size }: { url?: string | null; name: string; initial: string; size: number }) {
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: 9999,
        overflow: "hidden",
        flexShrink: 0,
        background: "var(--aurora-avatar-bg)",
        color: "var(--aurora-avatar-fg)",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: Math.round(size * 0.4),
        fontWeight: 600,
        boxShadow: "0 0 0 2px var(--aurora-surface-solid), 0 0 0 3px var(--aurora-border-strong)",
      }}
    >
      {url ? (
        <img src={url} alt={name} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      ) : (
        initial
      )}
    </div>
  );
}

function UserMenuPanel({
  anchor,
  variant,
  collapsed,
  panelRef,
  user,
  displayName,
  initial,
  isAdmin,
  isDesktop,
  onNav,
  onServer,
  onMobileConnect,
  onLogout,
  lang,
  appearance,
  look,
  glass,
  labels,
}: {
  anchor: Element | null;
  variant: "sidebar" | "header";
  collapsed: boolean;
  panelRef: React.RefObject<HTMLDivElement | null>;
  user: { email: string; role: string; avatar_url?: string | null };
  displayName: string;
  initial: string;
  isAdmin: boolean;
  isDesktop: boolean;
  onNav: () => void;
  onServer: () => void;
  onMobileConnect?: () => void;
  onLogout: () => void;
  lang: Segment;
  appearance: Segment;
  look: Segment;
  glass: Segment;
  labels: Record<"settings" | "devices" | "health" | "collector" | "admin" | "server" | "logout", string>;
}) {
  const [pos, setPos] = useState<React.CSSProperties | null>(null);

  useEffect(() => {
    const place = () => {
      if (!anchor) return;
      setPos(panelPosition(anchor.getBoundingClientRect(), variant, collapsed, window.innerWidth, window.innerHeight));
    };
    place();
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("resize", place);
    };
  }, [anchor, variant, collapsed]);

  if (!pos || typeof document === "undefined") return null;

  const tiles: { href: string; icon: IconName; label: string }[] = [
    { href: "/profile?tab=proactive", icon: "sparkles", label: "AI 执事" },
    { href: "/profile?tab=life", icon: "clock", label: "作息与时间" },
    { href: "/profile?tab=devices", icon: "devices", label: labels.devices },
    { href: "/profile?tab=health", icon: "activity", label: labels.health },
    ...(isDesktop ? [{ href: "/profile?tab=collector", icon: "terminal" as IconName, label: labels.collector }] : []),
    ...(isAdmin ? [{ href: "/admin", icon: "lock" as IconName, label: labels.admin }] : []),
  ];
  const fromBelow = variant === "sidebar";
  const maxHeight =
    pos.bottom !== undefined
      ? `calc(100dvh - ${Number(pos.bottom) + GAP}px)`
      : `calc(100dvh - ${Number(pos.top ?? 0) + GAP}px - var(--memento-tabbar-inset, 0px))`;

  return createPortal(
    <div
      ref={panelRef}
      role="menu"
      aria-label={labels.settings}
      className="memento-popover-solid memento-pop-in border border-[var(--aurora-border-strong)]"
      style={{
        position: "fixed",
        ...pos,
        maxHeight,
        overflowY: "auto",
        overscrollBehavior: "contain",
        zIndex: 1000,
        background: "var(--aurora-surface-solid)",
        borderRadius: 16,
        padding: 10,
        transformOrigin: fromBelow ? "bottom left" : "top right",
      }}
    >
      {/* Who is signed in; the card itself opens the settings */}
      <Link
        href="/profile"
        role="menuitem"
        onClick={onNav}
        className="um-card-hover active:scale-[0.98]"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "11px 12px",
          borderRadius: 12,
          textDecoration: "none",
          background: "var(--aurora-bg)",
          border: "1px solid var(--aurora-border)",
        }}
      >
        <Avatar url={user.avatar_url} name={displayName} initial={initial} size={38} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <span
              style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.01em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {displayName}
            </span>
            <span
              style={{
                flexShrink: 0,
                fontSize: 10,
                lineHeight: "16px",
                padding: "0 6px",
                borderRadius: 9999,
                background: "var(--aurora-chip)",
                color: "var(--aurora-fg2)",
                border: "1px solid var(--aurora-border)",
                fontWeight: 500,
              }}
            >
              {roleLabel(user.role)}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--aurora-fg3)", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {user.email}
          </div>
        </div>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 2, fontSize: 11, color: "var(--aurora-fg4)", flexShrink: 0 }}>
          <Icon name="settings" size={14} />
          <Icon name="chevron_right" size={12} />
        </span>
      </Link>

      {onMobileConnect && (
        <button
          type="button"
          role="menuitem"
          onClick={onMobileConnect}
          className="um-btn"
          data-testid="user-menu-mobile-connect"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            width: "100%",
            marginTop: 8,
            padding: "9px 11px",
            borderRadius: 12,
            border: "1px solid var(--aurora-border-strong)",
            background: "var(--aurora-chip)",
            color: "var(--aurora-fg1)",
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span
            style={{
              width: 28,
              height: 28,
              borderRadius: 8,
              flexShrink: 0,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              background: "var(--aurora-send-bg)",
              color: "var(--aurora-send-fg)",
            }}
          >
            <Icon name="smartphone" size={15} />
          </span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 12.5, fontWeight: 600 }}>连接手机 App</span>
            <span style={{ display: "block", fontSize: 11, color: "var(--aurora-fg3)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              显示二维码，手机扫码直连这台电脑
            </span>
          </span>
          <Icon name="chevron_right" size={13} />
        </button>
      )}

      {/* Shortcuts */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, marginTop: 8 }}>
        {tiles.map((tile) => (
          <Link
            key={tile.href}
            href={tile.href}
            role="menuitem"
            onClick={onNav}
            className="um-tile active:scale-[0.98]"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 9,
              padding: "8px 9px",
              borderRadius: 10,
              textDecoration: "none",
              color: "var(--aurora-fg1)",
              minWidth: 0,
              border: "1px solid transparent",
            }}
          >
            <span
              className="um-tile-icon"
              style={{
                width: 28,
                height: 28,
                borderRadius: 8,
                flexShrink: 0,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                background: "var(--aurora-chip)",
                color: "var(--aurora-fg2)",
                border: "1px solid var(--aurora-border)",
                transition: "background-color .14s ease, border-color .14s ease, color .14s ease",
              }}
            >
              <Icon name={tile.icon} size={14} />
            </span>
            <span style={{ fontSize: 12.5, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{tile.label}</span>
          </Link>
        ))}
      </div>

      {/* Appearance */}
      <div
        style={{
          margin: "8px 0 0",
          padding: "10px 11px",
          borderRadius: 12,
          background: "var(--aurora-bg)",
          border: "1px solid var(--aurora-border)",
          display: "grid",
          gap: 8,
        }}
      >
        <SegmentRow label="界面语言" {...lang} />
        <SegmentRow label="外观主题" {...appearance} />
        <SegmentRow label="界面风格" {...look} />
        <SegmentRow label="毛玻璃质感" {...glass} />
      </div>

      {/* Account */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--aurora-border)" }}>
        <button type="button" role="menuitem" onClick={onServer} className="um-btn active:scale-[0.98]" style={footBtn("var(--aurora-fg2)")}>
          <Icon name="server" size={14} />
          {labels.server}
        </button>
        <button type="button" role="menuitem" onClick={onLogout} className="um-btn um-danger active:scale-[0.98]" style={footBtn("var(--aurora-danger)")}>
          <Icon name="log_out" size={14} />
          {labels.logout}
        </button>
      </div>
      <style>{`
        .um-card-hover { transition: background-color 150ms ease, border-color 150ms ease, transform 120ms ease; }
        .um-card-hover:hover { border-color: var(--aurora-border-strong) !important; background-color: var(--aurora-chip) !important; }
        .um-tile { transition: background-color 150ms ease, border-color 150ms ease, transform 150ms ease, box-shadow 150ms ease; }
        .um-tile:hover { background-color: var(--aurora-bg) !important; border-color: var(--aurora-border-strong) !important; transform: translateY(-1px); box-shadow: 0 4px 12px -4px rgba(0, 0, 0, 0.10); }
        .um-tile:active { transform: scale(0.98); }
        .um-tile:hover .um-tile-icon { background-color: var(--aurora-surface-solid) !important; border-color: var(--aurora-border-strong) !important; color: var(--aurora-fg1) !important; }
        .um-card-hover:focus-visible, .um-tile:focus-visible, .um-btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--aurora-accent) 55%, transparent); outline-offset: 1px; }
        .um-btn { transition: background-color 150ms ease, border-color 150ms ease, transform 120ms ease; }
        .um-btn:hover { background-color: var(--aurora-bg) !important; border-color: var(--aurora-border-strong) !important; }
        .um-danger:hover { background-color: var(--aurora-danger-soft) !important; border-color: color-mix(in srgb, var(--aurora-danger) 30%, transparent) !important; }
        html[data-theme="dark"] .um-tile:hover { box-shadow: 0 6px 16px -4px rgba(0, 0, 0, 0.42); }
      `}</style>
    </div>,
    document.body,
  );
}

function footBtn(color: string): React.CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 34,
    borderRadius: 10,
    border: "1px solid var(--aurora-border)",
    background: "var(--aurora-surface-solid)",
    color,
    fontSize: 12.5,
    fontWeight: 500,
    cursor: "pointer",
    whiteSpace: "nowrap",
  };
}
