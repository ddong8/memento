"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { preloadI18nNamespacesForPath, useI18n } from "@/lib/i18n";
import { api } from "@/lib/api-client";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export function getIdlePrewarmRoutes(isMobileViewport: boolean, currentPathname?: string | null): string[] {
  const candidates = isMobileViewport
    ? ["/ask", "/memory", "/daily", "/inbox", "/profile"]
    : ["/ask", "/app", "/inbox", "/projects", "/memory"];
  const normalizedCurrent = (currentPathname || "").split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  return candidates.filter((route) => route !== normalizedCurrent);
}

/**
 * Zero-DOM idle route prewarmer mounted in AuthenticatedAppShell so mobile cold starts
 * keep bottom-tab route & i18n prewarming active even while the 985-line Sidebar is not mounted.
 */
export function MobileRoutePrewarmer() {
  const pathname = usePathname();
  const router = useRouter();
  const { locale } = useI18n();

  // Pre-warm primary top routes gradually during browser idle time so we never burst 9 simultaneous
  // RSC prefetches over HTTP/1.1 standalone (where 1 of 6 origin sockets is held by SSE).
  // On mobile viewports / native App shell, prioritize the 5 native bottom tabs + i18n slices + lightweight inbox data.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    let idleHandle: number | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const prewarmRoutes = () => {
      if (cancelled) return;
      const isMobile =
        document.documentElement?.getAttribute("data-client") === "mobile" || window.innerWidth < 768;
      const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      const constrainedNet = Boolean(conn?.saveData || conn?.effectiveType === "2g" || conn?.effectiveType === "slow-2g");
      const routes = getIdlePrewarmRoutes(isMobile, pathname);
      routes.forEach((r, idx) => {
        const timer = setTimeout(() => {
          if (cancelled) return;
          preloadI18nNamespacesForPath(locale, r);
          try {
            router.prefetch(r);
          } catch (err) {
            logWebDiagIfUnexpected("MobileRoutePrewarmer:prewarmRoutes", err);
          }
          if (isMobile && !constrainedNet && r === "/inbox" && localStorage.getItem("dr_token")) {
            void api.getTodos().catch((err) => {
              logWebDiagIfUnexpected("MobileRoutePrewarmer:prewarmRoutes:todos", err);
            });
          }
        }, idx * 350);
        timers.push(timer);
      });
    };

    const startTimer = setTimeout(() => {
      if (cancelled) return;
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(prewarmRoutes, { timeout: 2500 });
      } else {
        prewarmRoutes();
      }
    }, 1500);
    timers.push(startTimer);

    return () => {
      cancelled = true;
      if (idleHandle !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
      for (const timer of timers) clearTimeout(timer);
    };
  }, [locale, pathname, router]);

  return null;
}
