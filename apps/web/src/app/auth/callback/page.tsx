"use client";

import { useEffect } from "react";
import { useI18n } from "@/lib/i18n";
import { setStoredRefreshToken } from "@/lib/server-endpoint";
import { Glass } from "@/components/aurora/primitives";

/**
 * GitHub OAuth landing page. The server redirects here with the JWT in the
 * URL *fragment* (#token=...&next=...) so it never reaches server logs.
 * Store it, then hard-navigate (window.location.replace, NOT router.push)
 * on purpose: AuthProvider lazily initializes its token from localStorage
 * on first render, so a full reload is what makes it pick the token up.
 */
export default function AuthCallbackPage() {
  const { t } = useI18n();

  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const token = params.get("token");
    const refreshToken = params.get("refresh_token");
    const next = params.get("next");
    if (token) {
      localStorage.setItem("dr_token", token);
      if (refreshToken) {
        setStoredRefreshToken(refreshToken);
      }
      // Only allow same-origin relative paths — reject "//host" and "/\host"
      // (browsers normalize backslash to slash, making it protocol-relative).
      window.location.replace(
        next && next.startsWith("/") && !/^\/[/\\]/.test(next) ? next : "/ask",
      );
    } else {
      window.location.replace("/auth/login?error=github_oauth_failed");
    }
  }, []);

  return (
    <div
      className="app-region-no-drag"
      style={{
        minHeight: "100dvh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(56px + env(safe-area-inset-top, 0px)) 20px calc(24px + env(safe-area-inset-bottom, 0px))",
        position: "relative",
      }}
    >
      <div className="app-region-drag" aria-hidden="true" style={{ position: "fixed", top: 0, left: 0, right: 0, height: 48, zIndex: 10 }} />
      <Glass padding={36} radius={24} style={{ width: "100%", maxWidth: 380, position: "relative", zIndex: 20 }}>
        <p
          style={{
            margin: 0,
            fontSize: 14,
            color: "var(--aurora-fg2)",
            textAlign: "center",
            letterSpacing: "-0.01em",
          }}
        >
          {t.auth.signingIn}
        </p>
      </Glass>
    </div>
  );
}
