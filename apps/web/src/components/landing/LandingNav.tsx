"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { useI18n } from "@/lib/i18n";
import { LOCALE_META } from "@/lib/i18n/loader";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { ThemeToggle } from "@/components/aurora/primitives";
import styles from "./Landing.module.css";

export function LandingNav() {
  const { t, locale, setLocale } = useI18n();
  const { token, loading } = useAuth();
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!expanded) return;
    const closeOutside = (event: PointerEvent) => {
      if (!header.current?.contains(event.target as Node)) setExpanded(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [expanded]);
  const nextLocale = locale === "zh-CN" ? "en-US" : "zh-CN";

  return (
    <header
      ref={header}
      className={styles.header}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setExpanded(false);
      }}
      onKeyDown={(event) => {
        if (expanded && event.key === "Escape") {
          setExpanded(false);
          trigger.current?.focus();
        }
      }}
    >
      <div className={styles.navbar}>
        <Link href="/" className={styles.brand} onClick={() => setExpanded(false)}>
          <MementoMark size={33} radius={10} />
          {t.app.title}
        </Link>
        <button type="button" ref={trigger} className={styles.menu}
          aria-label={t.landing.nav_menu} aria-controls="landing-links" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          <Icon name={expanded ? "close" : "menu"} size={21} />
        </button>
        <nav id="landing-links" className={styles.links} data-open={expanded}
          aria-label={t.landing.nav_menu} onClick={() => setExpanded(false)}>
          <a href="#tour">{t.landing.nav_tour}</a>
          <a href="#video">{t.landing.nav_video}</a>
          <a href="#features">{t.landing.nav_features}</a>
          <a href="#workbench">{t.landing.nav_workbench}</a>
          <a href="#tools">{t.landing.nav_tools}</a>
          <a href="#desktop">{t.landing.nav_install}</a>
          <a href="https://github.com/ddong8/memento" target="_blank" rel="noreferrer">
            {t.landing.nav_github}<Icon name="external_link" size={13} />
          </a>
        </nav>
        <div className={styles.controls}>
          <button type="button" onClick={() => setLocale(nextLocale)}
            aria-label={LOCALE_META[nextLocale].label}>
            {locale === "zh-CN" ? "EN" : "中文"}
          </button>
          <ThemeToggle />
          <Link href={!loading && token ? "/ask" : "/auth/login"} className={styles.login}>
            {!loading && token ? t.landing.cta_dashboard : t.landing.cta_login}
            <Icon name="arrow_right" size={15} />
          </Link>
        </div>
      </div>
    </header>
  );
}
