"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { MementoMark } from "@/components/aurora/MementoMark";
import { useAuth } from "@/lib/auth-context";
import { useIsMacDesktop } from "@/hooks/useClientEnv";

/**
 * Pages anyone may open (privacy policy, help): signed in they sit in the app's own shell like any
 * other page; signed out (the login page's links, an App Store reviewer) the shell isn't there, so
 * this gives them the brand bar and page margins instead of text flush against the window edge.
 */
export function PublicPageFrame({ children }: { children: ReactNode }) {
  const { token, loading } = useAuth();
  const isMacDesktop = useIsMacDesktop();
  const [macFullScreen, setMacFullScreen] = useState(false);

  useEffect(() => {
    if (!isMacDesktop) return;
    const fills = (w: number, h: number) => w >= window.screen.width && h >= window.screen.height;
    const settle = () => setMacFullScreen(fills(window.outerWidth, window.outerHeight));
    const timers: number[] = [];
    const onResize = () => {
      setMacFullScreen(fills(window.innerWidth, window.innerHeight));
      timers.splice(0).forEach((timerId) => window.clearTimeout(timerId));
      timers.push(window.setTimeout(settle, 800), window.setTimeout(settle, 1600));
    };
    settle();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      timers.forEach((timerId) => window.clearTimeout(timerId));
    };
  }, [isMacDesktop]);

  if (token || loading) return <>{children}</>;

  const needsMacTrafficLightPad = isMacDesktop && !macFullScreen;

  return (
    <div className="min-h-dvh">
      <header
        className={`sticky top-0 z-10 flex items-center justify-between pt-[env(safe-area-inset-top,0px)] h-[calc(3.5rem+env(safe-area-inset-top,0px))] ${
          needsMacTrafficLightPad ? "pl-[86px] pr-5 sm:pr-8" : "px-5 sm:px-8"
        } app-region-drag`}
        style={{
          borderBottom: "1px solid var(--aurora-border)",
          background: "color-mix(in srgb, var(--aurora-bg) 88%, transparent)",
          backdropFilter: "blur(14px)",
          WebkitBackdropFilter: "blur(14px)",
        }}
      >
        <Link href="/" className="flex items-center gap-2.5 app-region-no-drag">
          <MementoMark size={28} radius={8} />
          <span className="text-[14px] font-semibold tracking-tight" style={{ color: "var(--aurora-fg1)" }}>
            Memento
          </span>
        </Link>
        <Link
          href="/auth/login"
          className="rounded-[10px] px-3 py-1.5 text-[13px] font-medium app-region-no-drag"
          style={{ background: "var(--aurora-primary-grad)", color: "#fff" }}
        >
          登录
        </Link>
      </header>
      <div className="px-5 pt-6 sm:px-8 sm:pt-10">{children}</div>
    </div>
  );
}
