"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";

const RELEASES_LATEST = "https://github.com/ddong8/memento/releases/latest";

type IconName = Parameters<typeof Icon>[0]["name"];

interface LatestReleaseInfo {
  version: string;
  publishedAt?: string | null;
}

export function DesktopBlock() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [release, setRelease] = useState<LatestReleaseInfo | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    fetch("/api/system/update/check?platform=darwin&version=0.0.0", { signal: ac.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { latest_version?: string; published_at?: string | null } | null) => {
        const ver = typeof data?.latest_version === "string" ? data.latest_version.trim() : "";
        if (ver && ver !== "0.0.0") {
          setRelease({
            version: ver.startsWith("v") ? ver : `v${ver}`,
            publishedAt: data?.published_at ?? null,
          });
        }
      })
      .catch(() => {});
    return () => ac.abort();
  }, []);

  const platforms: {
    os: string;
    ext: string;
    badge?: string;
    icon: IconName;
    featured?: boolean;
  }[] = [
    {
      os: t.landing.desktop_macos,
      ext: t.landing.desktop_macos_ext,
      badge: isEn ? "Standalone ready" : "内置单机版",
      icon: "apple",
      featured: true,
    },
    {
      os: t.landing.desktop_windows,
      ext: t.landing.desktop_windows_ext,
      badge: isEn ? "Standalone ready" : "内置单机版",
      icon: "windows",
      featured: true,
    },
    {
      os: t.landing.desktop_linux,
      ext: t.landing.desktop_linux_ext,
      icon: "linux",
    },
    {
      os: t.landing.desktop_ios,
      ext: t.landing.desktop_ios_ext,
      icon: "apple",
    },
    {
      os: t.landing.desktop_android,
      ext: t.landing.desktop_android_ext,
      icon: "devices",
    },
  ];

  const publishedDate = release?.publishedAt ? release.publishedAt.slice(0, 10) : null;

  return (
    <section
      id="desktop"
      style={{
        background: "#0B0A12",
        color: "#F3F2FA",
        borderTop: "1px solid rgba(255,255,255,0.08)",
        borderBottom: "1px solid rgba(255,255,255,0.08)",
        padding: "88px 24px 92px",
      }}
    >
      <div style={{ maxWidth: 1160, margin: "0 auto" }}>
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 20,
            marginBottom: 40,
          }}
        >
          <div style={{ maxWidth: 700 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
                marginBottom: 14,
              }}
            >
              <span
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  letterSpacing: "0.08em",
                  textTransform: "uppercase",
                  color: "#A78BFA",
                }}
              >
                {isEn ? "Download" : "客户端下载"}
              </span>
              {release && (
                <a
                  href={RELEASES_LATEST}
                  target="_blank"
                  rel="noreferrer"
                  style={{
                    fontSize: 12,
                    fontFamily: "var(--font-mono)",
                    fontVariantNumeric: "tabular-nums",
                    color: "rgba(243,242,250,0.62)",
                    textDecoration: "none",
                    borderLeft: "1px solid rgba(255,255,255,0.16)",
                    paddingLeft: 12,
                  }}
                >
                  {t.landing.desktop_latest_badge} {release.version}
                  {publishedDate ? ` · ${publishedDate}` : ""}
                </a>
              )}
            </div>

            <h2
              style={{
                margin: 0,
                fontSize: "clamp(28px, 3.8vw, 44px)",
                fontWeight: 700,
                color: "#FFFFFF",
                letterSpacing: "-0.032em",
                lineHeight: 1.12,
              }}
            >
              {t.landing.desktop_title}
            </h2>
            <p
              style={{
                margin: "14px 0 0",
                fontSize: 15.5,
                color: "rgba(243,242,250,0.68)",
                lineHeight: 1.6,
              }}
            >
              {t.landing.desktop_sub}
            </p>
          </div>

          <a
            href={RELEASES_LATEST}
            target="_blank"
            rel="noreferrer"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              height: 44,
              padding: "0 20px",
              borderRadius: 10,
              background: "#FFFFFF",
              color: "#0B0A12",
              fontSize: 14,
              fontWeight: 600,
              textDecoration: "none",
              whiteSpace: "nowrap",
              transition: "opacity 150ms ease",
            }}
          >
            <Icon name="download" size={15} />
            <span>{isEn ? "All Releases on GitHub" : "前往 GitHub Releases"}</span>
          </a>
        </div>

        {/* Hairline 5-platform download deck */}
        <div
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5"
          style={{
            border: "1px solid rgba(255,255,255,0.10)",
            borderRadius: 16,
            overflow: "hidden",
            background: "#12101C",
          }}
        >
          {platforms.map((p, idx) => (
            <DownloadTile
              key={p.os}
              os={p.os}
              ext={p.ext}
              badge={p.badge}
              icon={p.icon}
              featured={p.featured}
              hasRightBorder={idx < platforms.length - 1}
            />
          ))}
        </div>

        <p
          style={{
            marginTop: 22,
            marginBottom: 0,
            fontSize: 13.5,
            color: "rgba(243,242,250,0.50)",
            maxWidth: 820,
            lineHeight: 1.65,
          }}
        >
          {t.landing.desktop_note}
        </p>
      </div>
    </section>
  );
}

function DownloadTile({
  os,
  ext,
  badge,
  icon,
  featured,
  hasRightBorder,
}: {
  os: string;
  ext: string;
  badge?: string;
  icon: IconName;
  featured?: boolean;
  hasRightBorder: boolean;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);

  return (
    <a
      href={RELEASES_LATEST}
      target="_blank"
      rel="noreferrer"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={hasRightBorder ? "border-b lg:border-b-0 lg:border-r" : ""}
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: "24px 20px",
        textDecoration: "none",
        gap: 24,
        borderColor: "rgba(255,255,255,0.08)",
        background: hovered
          ? "rgba(139,92,246,0.12)"
          : featured
            ? "rgba(255,255,255,0.025)"
            : "transparent",
        transition: "background-color 150ms ease",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            background: "rgba(255,255,255,0.06)",
            border: "1px solid rgba(255,255,255,0.10)",
            color: "#FFFFFF",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={icon} size={17} />
        </div>
        <span
          style={{
            color: hovered ? "#C4B5FD" : "rgba(243,242,250,0.45)",
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontSize: 12,
            fontWeight: 500,
            transition: "color 150ms ease",
          }}
        >
          <span>{t.landing.desktop_btn}</span>
          <Icon name="arrow_right" size={13} />
        </span>
      </div>

      <div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span
            style={{
              fontSize: 16,
              fontWeight: 600,
              color: "#FFFFFF",
              letterSpacing: "-0.015em",
            }}
          >
            {os}
          </span>
          {badge && (
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                color: "#C4B5FD",
                letterSpacing: "0.02em",
              }}
            >
              · {badge}
            </span>
          )}
        </div>
        <div
          style={{
            fontSize: 12,
            color: "rgba(243,242,250,0.48)",
            marginTop: 6,
            fontFamily: "var(--font-mono)",
            lineHeight: 1.45,
          }}
        >
          {ext}
        </div>
      </div>
    </a>
  );
}
