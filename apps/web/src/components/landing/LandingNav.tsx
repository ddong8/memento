"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { useI18n, locales, type Locale } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { ThemeToggle } from "@/components/aurora/primitives";

export function LandingNav() {
  const { t, locale, setLocale } = useI18n();
  const { token, loading } = useAuth();
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header
      style={{
        position: "sticky",
        top: 0,
        zIndex: 40,
        padding: "12px 20px",
        background: scrolled ? "var(--aurora-surface)" : "transparent",
        backdropFilter: scrolled ? "var(--aurora-blur)" : "none",
        WebkitBackdropFilter: scrolled ? "var(--aurora-blur)" : "none",
        borderBottom: scrolled ? "1px solid var(--aurora-border)" : "1px solid transparent",
        transition: "background-color 180ms cubic-bezier(0.22, 1, 0.36, 1), border-color 180ms cubic-bezier(0.22, 1, 0.36, 1)",
      }}
    >
      <div
        style={{
          maxWidth: 1160,
          margin: "0 auto",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
        }}
      >
        {/* Brand Masthead — clear visual anchor */}
        <Link
          href="/"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 10,
            textDecoration: "none",
            color: "var(--aurora-fg1)",
            flexShrink: 0,
          }}
        >
          <MementoMark size={30} radius={8} />
          <span
            style={{
              fontWeight: 700,
              fontSize: 18,
              letterSpacing: "-0.035em",
              whiteSpace: "nowrap",
            }}
          >
            {t.app.title}
          </span>
        </Link>

        {/* Clean single-line centered nav links */}
        <nav
          aria-label="Primary"
          className="hidden md:flex"
          style={{ alignItems: "center", gap: 28 }}
        >
          <NavLink href="#video">{t.landing.nav_video}</NavLink>
          <NavLink href="#features">{t.landing.nav_features}</NavLink>
          <NavLink href="#workbench">{t.landing.nav_workbench}</NavLink>
          <NavLink href="#tools">{t.landing.nav_tools}</NavLink>
          <NavLink href="#desktop">{t.landing.nav_install}</NavLink>
          <NavLink href="https://github.com/ddong8/memento" external>
            {t.landing.nav_github}
          </NavLink>
        </nav>

        {/* Minimal right controls — zero developer skin clutter */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <button
            type="button"
            onClick={() => setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}
            aria-label={`Switch to ${locales[locale === "zh-CN" ? "en-US" : "zh-CN"].label}`}
            style={{
              height: 32,
              padding: "0 10px",
              borderRadius: 8,
              fontSize: 13,
              fontWeight: 500,
              border: "1px solid var(--aurora-border)",
              background: "var(--aurora-surface-solid)",
              color: "var(--aurora-fg2)",
              cursor: "pointer",
              whiteSpace: "nowrap",
              transition: "border-color 160ms ease, color 160ms ease",
            }}
          >
            {(locale as Locale) === "zh-CN" ? "EN" : "中文"}
          </button>
          <ThemeToggle />
          {!loading && (
            <Link href={token ? "/ask" : "/auth/login"} style={{ textDecoration: "none" }}>
              <button
                type="button"
                className="aurora-btn aurora-btn-sm"
                style={{ height: 32, padding: "0 14px", fontSize: 13 }}
              >
                {token ? t.landing.cta_dashboard : t.landing.cta_login}
                <Icon name="arrow_right" size={13} />
              </button>
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}

function NavLink({
  href,
  children,
  external = false,
}: {
  href: string;
  children: React.ReactNode;
  external?: boolean;
}) {
  const Comp = external ? "a" : Link;
  const props = external ? { href, target: "_blank", rel: "noreferrer" } : { href };
  return (
    <Comp
      {...props}
      style={{
        fontSize: 14,
        fontWeight: 500,
        color: "var(--aurora-fg3)",
        textDecoration: "none",
        letterSpacing: "-0.01em",
        whiteSpace: "nowrap",
        transition: "color 150ms ease",
      }}
      onMouseEnter={(e) => (e.currentTarget.style.color = "var(--aurora-fg1)")}
      onMouseLeave={(e) => (e.currentTarget.style.color = "var(--aurora-fg3)")}
    >
      {children}
    </Comp>
  );
}
