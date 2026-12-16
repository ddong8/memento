"use client";

import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";

type IconName = Parameters<typeof Icon>[0]["name"];

export function HowItWorks() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const steps: { num: string; icon: IconName; title: string; desc: string }[] = [
    { num: "01", icon: "devices", title: t.landing.how_1_title, desc: t.landing.how_1_desc },
    { num: "02", icon: "server", title: t.landing.how_2_title, desc: t.landing.how_2_desc },
    { num: "03", icon: "layers", title: t.landing.how_3_title, desc: t.landing.how_3_desc },
  ];

  return (
    <section
      style={{
        padding: "76px 24px 88px",
        maxWidth: 1160,
        margin: "0 auto",
      }}
    >
      <div style={{ maxWidth: 660, marginBottom: 40 }}>
        <div
          style={{
            fontSize: 12,
            fontWeight: 600,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "var(--aurora-accent)",
            marginBottom: 12,
          }}
        >
          {isEn ? "Architecture" : "工作原理"}
        </div>
        <h2
          style={{
            margin: 0,
            fontSize: "clamp(26px, 3.6vw, 40px)",
            fontWeight: 700,
            color: "var(--aurora-fg1)",
            letterSpacing: "-0.032em",
            lineHeight: 1.14,
          }}
        >
          {t.landing.how_title}
        </h2>
        <p
          style={{
            margin: "12px 0 0",
            fontSize: 15.5,
            color: "var(--aurora-fg3)",
            lineHeight: 1.6,
          }}
        >
          {t.landing.how_sub}
        </p>
      </div>

      {/* Architectural hairline 3-stage pipeline */}
      <div
        className="grid grid-cols-1 md:grid-cols-3"
        style={{
          borderTop: "1px solid var(--aurora-border)",
          borderBottom: "1px solid var(--aurora-border)",
        }}
      >
        {steps.map((s, i) => (
          <div
            key={s.num}
            className={i < steps.length - 1 ? "border-b md:border-b-0 md:border-r" : ""}
            style={{
              padding: "32px 28px 34px",
              paddingLeft: i === 0 ? 0 : undefined,
              borderColor: "var(--aurora-border)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: 13,
                  fontWeight: 600,
                  color: "var(--aurora-accent)",
                  fontVariantNumeric: "tabular-nums",
                  letterSpacing: "0.04em",
                }}
              >
                {s.num}
              </span>
              <span
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 9,
                  background: "var(--aurora-surface-mute)",
                  border: "1px solid var(--aurora-border)",
                  color: "var(--aurora-fg2)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name={s.icon} size={15} />
              </span>
            </div>

            <h3
              style={{
                margin: "4px 0 0",
                fontSize: 17.5,
                fontWeight: 600,
                color: "var(--aurora-fg1)",
                letterSpacing: "-0.02em",
                lineHeight: 1.3,
              }}
            >
              {s.title}
            </h3>
            <p
              style={{
                margin: 0,
                fontSize: 14,
                color: "var(--aurora-fg3)",
                lineHeight: 1.66,
              }}
            >
              {s.desc}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}
