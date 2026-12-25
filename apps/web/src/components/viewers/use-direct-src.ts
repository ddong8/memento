"use client";

import { useCallback, useEffect, useState } from "react";
import { useMediaSource } from "@/lib/media-source";
import { _getToken, isPublicSharePathname } from "@/lib/server-endpoint";
import type { ResolvedMedia } from "./media-utils";

/**
 * Pure lightweight check matching `lib/p2p.ts#viaRelay` so callers don't statically pull
 * the 17 KB WebRTC module into `/ask` or route initial chunks unless a file is actually
 * streamed through a remote device relay.
 */
function isRelayedMedia(r: { playUrl: string; relayUrl?: string | null }): boolean {
  if (!r.relayUrl || !r.relayUrl.includes("/files/stream") || r.playUrl !== r.relayUrl) return false;
  if (/(?:^|[?&])(?:share_token|file_sig)=/.test(r.relayUrl)) return false;
  if (typeof window !== "undefined" && (isPublicSharePathname() || !_getToken())) return false;
  return true;
}

/**
 * A relayed file's URL straight from its device over WebRTC (lib/p2p) when a direct path comes up, else
 * the relay URL; null while finding out (a few seconds at most, at once when the device recently had no
 * direct path). `fail` goes back to the relay when the direct URL breaks.
 */
export function useDirectSrc(r: ResolvedMedia, enabled = true): { src: string | null; fail: () => void } {
  const relayed = enabled && isRelayedMedia(r);
  const [got, setGot] = useState<{ for: string; url: string } | null>(null);
  useEffect(() => {
    if (!relayed) return;
    let cancelled = false;
    void import("@/lib/p2p")
      .then((mod) => mod.directMediaUrl(r.playUrl))
      .then((u) => {
        if (!cancelled) setGot({ for: r.playUrl, url: u ?? r.playUrl });
      })
      .catch(() => {
        if (!cancelled) setGot({ for: r.playUrl, url: r.playUrl });
      });
    return () => {
      cancelled = true;
    };
  }, [relayed, r.playUrl]);
  const src = useMediaSource(!relayed ? r.playUrl : got?.for === r.playUrl ? got.url : null);
  const fail = useCallback(() => {
    if (src && src.startsWith("/p2p/")) {
      void import("@/lib/p2p")
        .then((mod) => mod.markDirectFailed(src))
        .catch(() => {});
      setGot({ for: r.playUrl, url: r.playUrl });
    }
  }, [src, r.playUrl]);
  return { src, fail };
}
