"use client";

import { useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass, GhostInput } from "@/components/aurora/primitives";
import { GithubLoginSection, SsoLoginButton, useAuthOptions } from "@/app/auth/github-login";
import { WechatLoginSection, WechatMark } from "@/app/auth/wechat-login";

export interface AdminElevationGateProps {
  email: string;
  role: string;
  onElevated: () => void;
}

/**
 * Inline Apple-style privilege elevation gate shown when an admin/owner opens `/admin`
 * using a restricted `collector_exchange` desktop session. Upgrading in-place issues a
 * `full` interactive JWT + refresh token without signing out other devices.
 */
export function AdminElevationGate({ email, role, onElevated }: AdminElevationGateProps) {
  const { login } = useAuth();
  const { t } = useI18n();
  const authOptions = useAuthOptions();
  const defaultIsWechat = email.toLowerCase().endsWith("@memento.local");
  const [authTab, setAuthTab] = useState<"password" | "wechat">(defaultIsWechat ? "wechat" : "password");
  const [tabTouched, setTabTouched] = useState(false);
  const [ownerPassword, setOwnerPassword] = useState(false);
  const [inputEmail, setInputEmail] = useState(email);
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const classicLogin = authOptions.password_login || ownerPassword;
  const wechatEnabled = authOptions.wechat_enabled && authOptions.password_login;
  const githubEnabled = authOptions.github_enabled && authOptions.password_login;
  const effectiveTab: "password" | "wechat" = !wechatEnabled
    ? "password"
    : tabTouched
      ? authTab
      : defaultIsWechat
        ? "wechat"
        : "password";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError("");
    setSubmitting(true);
    try {
      await login(inputEmail.trim(), password);
      setPassword("");
      onElevated();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      setError(msg.startsWith("API 429") ? t.admin.elevateTooManyAttempts : t.admin.elevateFailed);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="admin-elevation-gate"
      className="w-full max-w-[440px] mx-auto my-6 sm:my-12 min-w-0"
    >
      <Glass padding="clamp(20px, 4vw, 32px)" radius={22}>
        <div className="flex flex-col items-center text-center mb-6">
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: 14,
              background: "var(--aurora-accent-soft)",
              border: "1px solid var(--aurora-border)",
              color: "var(--aurora-accent)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              marginBottom: 14,
            }}
          >
            <Icon name="lock" size={22} strokeWidth={2} />
          </div>
          <h2
            style={{
              margin: 0,
              fontSize: 19,
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.02em",
            }}
          >
            {t.admin.elevateTitle}
          </h2>
          <p
            style={{
              margin: "8px 0 0",
              fontSize: 13,
              lineHeight: 1.6,
              color: "var(--aurora-fg3)",
            }}
          >
            {t.admin.elevateSubtitle}
          </p>
        </div>

        {/* Account identity pill */}
        <div
          className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl mb-5 min-w-0"
          style={{
            background: "var(--aurora-bg-grouped)",
            border: "1px solid var(--aurora-border)",
            fontSize: 12,
          }}
        >
          <span style={{ color: "var(--aurora-fg4)", flexShrink: 0 }}>{t.admin.elevateAccountHint}</span>
          <span
            className="truncate"
            style={{
              color: "var(--aurora-fg1)",
              fontWeight: 500,
              fontFamily: "var(--font-mono)",
              fontSize: 12,
            }}
          >
            {email}
          </span>
        </div>

        {authOptions.sso_enabled && (
          <div className="flex flex-col gap-3 mb-4">
            <SsoLoginButton name={authOptions.sso_name} nextPath="/admin" />
            {classicLogin && (
              <div className="flex items-center gap-2.5 my-1">
                <div style={{ flex: 1, height: 1, background: "var(--aurora-border)" }} />
                <span style={{ fontSize: 12, color: "var(--aurora-fg4)" }}>{t.auth.orContinueWith}</span>
                <div style={{ flex: 1, height: 1, background: "var(--aurora-border)" }} />
              </div>
            )}
          </div>
        )}

        {!classicLogin && role === "owner" && (
          <button
            type="button"
            onClick={() => {
              setOwnerPassword(true);
              setTabTouched(true);
              setAuthTab("password");
            }}
            style={{
              display: "block",
              margin: "12px auto 0",
              background: "none",
              border: "none",
              color: "var(--aurora-fg4)",
              fontSize: 12,
              cursor: "pointer",
              textDecoration: "underline",
            }}
          >
            {t.auth.ownerPasswordLogin}
          </button>
        )}

        {classicLogin && (
          <>
            {wechatEnabled && (
              <div
                style={{
                  display: "flex",
                  background: "var(--aurora-chip)",
                  borderRadius: 10,
                  padding: 3,
                  marginBottom: 18,
                  border: "1px solid var(--aurora-border)",
                }}
              >
                <button
                  type="button"
                  aria-pressed={effectiveTab === "password"}
                  onClick={() => {
                    setTabTouched(true);
                    setAuthTab("password");
                  }}
                  style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                    padding: "7px 0",
                    fontSize: 13,
                    fontWeight: effectiveTab === "password" ? 600 : 500,
                    color: effectiveTab === "password" ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                    background: effectiveTab === "password" ? "var(--aurora-surface-solid)" : "transparent",
                    borderRadius: 8,
                    border: "none",
                    cursor: "pointer",
                    boxShadow: effectiveTab === "password" ? "0 1px 3px rgba(0, 0, 0, 0.08)" : "none",
                    transition: "background-color 150ms ease, color 150ms ease, box-shadow 150ms ease",
                  }}
                >
                  <Icon name="lock" size={14} />
                  {t.admin.elevatePasswordTab}
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveTab === "wechat"}
                  onClick={() => {
                    setTabTouched(true);
                    setAuthTab("wechat");
                  }}
                  style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                    padding: "7px 0",
                    fontSize: 13,
                    fontWeight: effectiveTab === "wechat" ? 600 : 500,
                    color: effectiveTab === "wechat" ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                    background: effectiveTab === "wechat" ? "var(--aurora-surface-solid)" : "transparent",
                    borderRadius: 8,
                    border: "none",
                    cursor: "pointer",
                    boxShadow: effectiveTab === "wechat" ? "0 1px 3px rgba(0, 0, 0, 0.08)" : "none",
                    transition: "background-color 150ms ease, color 150ms ease, box-shadow 150ms ease",
                  }}
                >
                  <WechatMark size={15} />
                  {t.admin.elevateWechatTab}
                </button>
              </div>
            )}

            {effectiveTab === "wechat" ? (
              <WechatLoginSection onAuthenticated={onElevated} />
            ) : (
              <>
                <form onSubmit={handleSubmit} className="flex flex-col gap-3">
                  {error && (
                    <div
                      role="alert"
                      style={{
                        padding: "10px 12px",
                        borderRadius: 10,
                        background: "var(--aurora-danger-soft)",
                        color: "var(--aurora-danger)",
                        fontSize: 12.5,
                      }}
                    >
                      {error}
                    </div>
                  )}
                  <GhostInput
                    type="email"
                    autoComplete="username"
                    aria-label={t.auth.email}
                    placeholder={t.auth.email}
                    value={inputEmail}
                    onChange={(e) => setInputEmail(e.target.value)}
                    required
                    icon="user"
                  />
                  <GhostInput
                    type="password"
                    autoComplete="current-password"
                    aria-label={t.auth.password}
                    placeholder={t.auth.password}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    autoFocus
                    icon="lock"
                  />
                  <Btn
                    type="submit"
                    size="lg"
                    disabled={submitting}
                    style={{ marginTop: 4, width: "100%", justifyContent: "center" }}
                    iconRight="arrow_right"
                  >
                    {submitting ? t.admin.elevateVerifying : t.admin.elevateSubmit}
                  </Btn>
                </form>
                {githubEnabled && <GithubLoginSection nextPath="/admin" />}
              </>
            )}
          </>
        )}

        <p
          style={{
            margin: "16px 0 0",
            fontSize: 11.5,
            lineHeight: 1.55,
            color: "var(--aurora-fg4)",
            textAlign: "center",
          }}
        >
          {t.admin.elevateHint}
        </p>
      </Glass>
    </div>
  );
}
