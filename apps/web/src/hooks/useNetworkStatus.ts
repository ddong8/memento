"use client";

import { useEffect, useState } from "react";

import { triggerHapticFeedback } from "@/lib/native-notify";

/**
 * The browser's online state for the offline capsule: `offline` while the network is gone, `recovered` for 2.5
 * seconds after it comes back. A light haptic tap on each change (phones).
 */
export function useNetworkStatus(): { offline: boolean; recovered: boolean } {
  const [isOffline, setIsOffline] = useState<boolean>(false);
  const [offlineRecovered, setOfflineRecovered] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let recoveredTimer: ReturnType<typeof setTimeout> | null = null;
    const handleOffline = () => {
      if (recoveredTimer) clearTimeout(recoveredTimer);
      setIsOffline(true);
      setOfflineRecovered(false);
      triggerHapticFeedback(20);
    };
    const handleOnline = () => {
      setIsOffline(false);
      setOfflineRecovered(true);
      triggerHapticFeedback(12);
      if (recoveredTimer) clearTimeout(recoveredTimer);
      recoveredTimer = setTimeout(() => setOfflineRecovered(false), 2500);
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      if (recoveredTimer) clearTimeout(recoveredTimer);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  return { offline: isOffline, recovered: offlineRecovered };
}
