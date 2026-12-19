"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { logWebDiag } from "@/lib/diag-log";

/**
 * Lightweight client redirect island mounted on the SSR landing page ("/").
 * Keeps the landing page Server Component renderable while still redirecting
 * signed-in web users to their last visited workspace route and Electron
 * desktop users straight to sign-in.
 */
export function HomeClientRedirect() {
  const router = useRouter();

  useEffect(() => {
    if (typeof window === "undefined") return;
    let token: string | null = null;
    let lastRoute = "/ask";
    try {
      token = localStorage.getItem("dr_token");
      if (token) {
        lastRoute = localStorage.getItem("memento_last_route") || "/ask";
      }
    } catch (err) {
      logWebDiag("landing.redirect_storage_read_failed", err);
    }

    if (token) {
      router.replace(lastRoute);
      return;
    }

    if (window.mementoDesktop) {
      router.replace("/auth/login");
    }
  }, [router]);

  return null;
}
