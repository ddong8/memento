"use client";

import { useEffect, useState } from "react";
import { desktop } from "@/lib/desktop";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export const OPEN_MOBILE_CONNECT_EVENT = "memento:open-mobile-connect";

export function openMobileConnect() {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(OPEN_MOBILE_CONNECT_EVENT));
}

/** Whether this window is the desktop app running on its own built-in server (the QR only works there). */
export function useStandaloneMobileConnect(enabled = true): boolean {
  const [standalone, setStandalone] = useState(false);
  useEffect(() => {
    const bridge = desktop()?.mobileConnect;
    if (!enabled || !bridge) return;
    let alive = true;
    bridge
      .status()
      .then((st) => alive && setStandalone(!!st?.isStandalone))
      .catch((err) => { logWebDiagIfUnexpected("MobileConnectModal:useStandaloneMobileConnect", err); });
    return () => {
      alive = false;
    };
  }, [enabled]);
  return standalone;
}
