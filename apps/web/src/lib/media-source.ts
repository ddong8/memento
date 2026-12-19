"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { ensureMediaTicket, peekMediaTicket, subscribeMediaTicket } from "./media-ticket";
import { _getToken, getApiBase } from "./server-endpoint";

const ready = () => !_getToken() || !!peekMediaTicket();
const currentTicket = () => (!_getToken() ? "" : peekMediaTicket());
const serverPending = () => false;
const serverTicket = () => null;
const skip = () => true;
const skipTicket = () => "";
const noopSubscribe = () => () => {};

/** Native media elements cannot attach Authorization. Delay only authenticated relay
 * requests, leaving signed shares, local disk, WebRTC and external URLs untouched. */
export function useMediaTicketReady(enabled = true): boolean {
  const available = useSyncExternalStore(
    enabled ? subscribeMediaTicket : noopSubscribe,
    enabled ? ready : skip,
    enabled ? serverPending : skip,
  );
  useEffect(() => {
    if (enabled && !available) void ensureMediaTicket();
  }, [enabled, available]);
  return available;
}

function scopedTarget(raw: string): URL | null {
  if (!raw || !/^(?:https?:\/\/|\/(?!\/))/i.test(raw)) return null;
  try {
    const base = new URL(getApiBase().replace(/\/+$/, "") + "/");
    const url = new URL(raw, base);
    if (url.origin !== base.origin || url.username || url.password || !url.pathname.startsWith(base.pathname)) return null;
    // Shared files already have an independent credential bound to the link.
    if (["share_token", "file_sig", "sig", "token", "access_token"].some(key => url.searchParams.has(key))) return null;
    const route = url.pathname.slice(base.pathname.length);
    if (!/^api\/(?:devices\/[^/]+\/files\/stream\/|studio\/(?:assets$|episodes\/[^/]+\/(?:latest-video|publish\/bundle\.zip)$))/.test(route)) return null;
    return url;
  } catch {
    return null;
  }
}

/** Re-sign a stale link only for the configured API's media routes. */
export function mediaSource(raw: string, available: boolean): string | null {
  const url = scopedTarget(raw);
  if (!url || !_getToken()) return raw;
  const ticket = available ? peekMediaTicket() : null;
  if (!ticket) return null;
  if (url.searchParams.get("ticket") === ticket) return raw;
  url.searchParams.set("ticket", ticket);
  return url.href;
}

/** Keep the current stream stable across routine cookie renewal, especially while seeking. */
export function useMediaSource(raw?: string | null): string | null {
  const required = !!raw && !!scopedTarget(raw);
  const available = useMediaTicketReady(required);
  return useMemo(() => raw ? mediaSource(raw, available) : null, [raw, available]);
}

/** Keep download / external links signed with the latest ticket across routine renewals. */
export function useFreshMediaSource(raw?: string | null): string | null {
  const required = !!raw && !!scopedTarget(raw);
  const ticket = useSyncExternalStore(
    required ? subscribeMediaTicket : noopSubscribe,
    required ? currentTicket : skipTicket,
    required ? serverTicket : skipTicket,
  );
  useEffect(() => {
    if (required && ticket === null) void ensureMediaTicket();
  }, [required, ticket]);
  return useMemo(() => (raw ? mediaSource(raw, ticket !== null) : null), [raw, ticket]);
}

export async function readyMediaSource(raw: string, opts?: { force?: boolean }): Promise<string | null> {
  const token = _getToken();
  if (!token || !scopedTarget(raw)) return raw;
  const base = getApiBase();
  if (opts?.force || !peekMediaTicket()) await ensureMediaTicket(token, opts?.force ? { force: true } : undefined);
  if (token !== _getToken() || base !== getApiBase()) return null;
  return mediaSource(raw, true);
}
