"use client";

import { useEffect, useRef, useState } from "react";
import { logWebDiag } from "@/lib/diag-log";
import { isTrustedRelayApiUrl } from "@/lib/server-endpoint";

// Token hand-off target for the Memento desktop app. The desktop client
// already authenticated the user (in-app register/login), mints a fresh
// web JWT, and loads this page with `#token=<JWT>` in the URL hash. We
// persist it the same way the normal login flow does (localStorage
// `dr_token`) and then do a FULL navigation to /app — a hard reload so
// AuthProvider re-mounts and lazy-inits its token from localStorage
// (a client-side router push would keep the stale null-token provider
// and bounce straight back to /auth/login).
//
// Hash (not query string) keeps the JWT out of server logs / Referer.
export default function HandoffPage() {
  const [failed, setFailed] = useState(false);
  const handledRef = useRef(false);

  useEffect(() => {
    if (handledRef.current) return;
    handledRef.current = true;

    const hash = window.location.hash.replace(/^#/, "");
    const params = new URLSearchParams(hash);
    const token = params.get("token");
    const next = params.get("next");
    const api = params.get("api");
    // Only allow same-origin relative paths — reject "//host" and "/\host"
    // (browsers normalize backslash to slash, making it protocol-relative).
    let savedLastRoute: string | null = null;
    try {
      savedLastRoute = localStorage.getItem("memento_last_route");
    } catch (err) {
      logWebDiag("auth.handoff_read_last_route_failed", err);
    }

    const hasExplicitNext = next && next !== "/" && next.startsWith("/") && !/^\/[/\\]/.test(next);
    const dest = hasExplicitNext
      ? next
      : (savedLastRoute && savedLastRoute.startsWith("/") && !/^\/[/\\]/.test(savedLastRoute) ? savedLastRoute : "/ask");

    if (!token) {
      queueMicrotask(() => setFailed(true));
      return;
    }
    try {
      localStorage.setItem("dr_token", token);
      // Mobile standalone relay mode passes `&api=<same-origin-or-relay-subdomain>/api/relay/t/<id>` or `&api=clear`.
      // Restrict strictly to same-origin or sibling `relay.<parent>` `/api/relay/t/` paths so external links can never redirect API traffic.
      if (api === "clear") {
        localStorage.removeItem("memento_custom_server");
      } else if (api) {
        const cleanApi = api.trim().replace(/\/+$/, "");
        if (isTrustedRelayApiUrl(cleanApi, window.location.origin)) {
          localStorage.setItem("memento_custom_server", cleanApi);
        }
      }
    } catch {
      queueMicrotask(() => setFailed(true));
      return;
    }
    window.location.replace(dest);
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
        color: "var(--aurora-fg3)",
        fontSize: 14,
        position: "relative",
      }}
    >
      <div className="app-region-drag" aria-hidden="true" style={{ position: "fixed", top: 0, left: 0, right: 0, height: 48, zIndex: 10 }} />
      {failed ? (
        <span>
          登录交接失败，
          <a href="/auth/login" className="app-region-no-drag" style={{ color: "var(--aurora-accent)" }}>
            返回登录页
          </a>
        </span>
      ) : (
        <span>正在为你登录…</span>
      )}
    </div>
  );
}
