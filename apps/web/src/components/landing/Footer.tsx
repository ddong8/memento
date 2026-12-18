"use client";

import { useI18n } from "@/lib/i18n";
import { MementoMark } from "@/components/aurora/MementoMark";

const GITHUB_REPO = "https://github.com/ddong8/memento";
const GITHUB_DOCS = "https://github.com/ddong8/memento#readme";
const GITHUB_RELEASES = "https://github.com/ddong8/memento/releases/latest";

export function Footer() {
  const { t } = useI18n();
  return (
    <footer
      style={{
        borderTop: "1px solid var(--aurora-border)",
        background: "var(--aurora-surface-mute)",
      }}
    >
      <div
        style={{
          maxWidth: 1160,
          margin: "0 auto",
          padding: "36px 24px 44px",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 18,
          fontSize: 13,
          color: "var(--aurora-fg4)",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
          <MementoMark size={22} radius={6} />
          <span>
            © <span suppressHydrationWarning>{new Date().getFullYear()}</span> Memento · {t.landing.footer_tagline}
          </span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 20 }}>
          <FooterLink href="#video">{t.landing.nav_video}</FooterLink>
          <FooterLink href={GITHUB_REPO}>{t.landing.footer_github}</FooterLink>
          <FooterLink href={GITHUB_RELEASES}>{t.landing.footer_download}</FooterLink>
          <FooterLink href="/install">{t.landing.footer_install}</FooterLink>
          <FooterLink href={GITHUB_DOCS}>{t.landing.footer_docs}</FooterLink>
          <FooterLink href="/privacy">{t.landing.footer_privacy}</FooterLink>
          <FooterLink href="/support">{t.landing.footer_support}</FooterLink>
        </div>
      </div>
    </footer>
  );
}

function FooterLink({ href, children }: { href: string; children: React.ReactNode }) {
  const external = href.startsWith("http");
  return (
    <a
      href={href}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
      style={{
        color: "var(--aurora-fg3)",
        textDecoration: "none",
        transition: "color 150ms ease",
      }}
      onMouseEnter={(e) => (e.currentTarget.style.color = "var(--aurora-accent)")}
      onMouseLeave={(e) => (e.currentTarget.style.color = "var(--aurora-fg3)")}
    >
      {children}
    </a>
  );
}
