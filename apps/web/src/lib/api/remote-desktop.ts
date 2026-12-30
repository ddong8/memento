import type {
  RemoteDesktopCodecPreference,
  RemoteDesktopDeviceStatus,
  RemoteDesktopDisplayInfo,
  RemoteDesktopIceServer,
  RemoteDesktopInputMessage,
  RemoteDesktopPermissions,
  RemoteDesktopQuality,
} from "@memento/core";
import { apiFetch } from "./http";
import {
  _getToken,
  getApiBase,
  getStoredRefreshToken,
  trySingleFlightRefresh,
} from "../server-endpoint";

export interface CreateRemoteDesktopSessionRequest {
  device_id: string;
  display_id?: string;
  quality?: RemoteDesktopQuality;
  audio?: boolean;
  view_only?: boolean;
}

export interface CreateRemoteDesktopSessionResponse {
  session_id: string;
  device_id: string;
  device_name?: string;
  ice_servers: RemoteDesktopIceServer[];
  has_turn: boolean;
  displays: RemoteDesktopDisplayInfo[];
  platform?: string;
  permissions?: RemoteDesktopPermissions;
}

export interface SendRemoteDesktopOfferRequest {
  sdp: string;
  display_id?: string;
  quality?: RemoteDesktopQuality;
  codec_preference?: RemoteDesktopCodecPreference;
  fps?: number;
  audio?: boolean;
  view_only?: boolean;
  ice_restart?: boolean;
}

export interface SendRemoteDesktopOfferResponse {
  ok: true;
  answer_sdp: string;
  displays: RemoteDesktopDisplayInfo[];
  active_display_id?: string;
  platform?: string;
  permissions?: RemoteDesktopPermissions;
}

export type RemoteDesktopSseEvent =
  | { type: "ice"; candidate: RTCIceCandidateInit | null }
  | { type: "state"; state?: string; detail?: string; permissions?: RemoteDesktopPermissions }
  | { type: "displays"; displays: RemoteDesktopDisplayInfo[]; active_display_id?: string; activeDisplayId?: string }
  | { type: "ended"; reason?: string }
  | { type: "ping"; ts?: number };

export interface RemoteDesktopSseHandlers {
  onEvent?: (event: RemoteDesktopSseEvent) => void;
  onIce?: (candidate: RTCIceCandidateInit) => void;
  onState?: (state: string, detail?: string, permissions?: RemoteDesktopPermissions) => void;
  onDisplays?: (displays: RemoteDesktopDisplayInfo[], activeDisplayId?: string) => void;
  onEnded?: (reason?: string) => void;
  onOpen?: () => void;
  onError?: (err: Error) => void;
}

export function getRemoteDesktopDeviceStatus(
  deviceId: string,
  opts?: { signal?: AbortSignal },
): Promise<RemoteDesktopDeviceStatus> {
  return apiFetch<RemoteDesktopDeviceStatus>(
    `/api/remote-desktop/devices/${encodeURIComponent(deviceId)}/status`,
    {
      method: "GET",
      skipCache: true,
      signal: opts?.signal,
    },
  );
}

export function createRemoteDesktopSession(
  body: CreateRemoteDesktopSessionRequest,
): Promise<CreateRemoteDesktopSessionResponse> {
  return apiFetch<CreateRemoteDesktopSessionResponse>("/api/remote-desktop/sessions", {
    method: "POST",
    body: JSON.stringify(body),
    skipCache: true,
  });
}

export function sendRemoteDesktopOffer(
  sessionId: string,
  body: SendRemoteDesktopOfferRequest,
): Promise<SendRemoteDesktopOfferResponse> {
  return apiFetch<SendRemoteDesktopOfferResponse>(
    `/api/remote-desktop/sessions/${encodeURIComponent(sessionId)}/offer`,
    {
      method: "POST",
      body: JSON.stringify(body),
      skipCache: true,
    },
  );
}

export function sendRemoteDesktopIceCandidate(
  sessionId: string,
  candidate: RTCIceCandidateInit,
): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(
    `/api/remote-desktop/sessions/${encodeURIComponent(sessionId)}/ice`,
    {
      method: "POST",
      body: JSON.stringify({ candidate }),
      skipCache: true,
    },
  );
}

export function sendRemoteDesktopControl(
  sessionId: string,
  command: RemoteDesktopInputMessage,
): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(
    `/api/remote-desktop/sessions/${encodeURIComponent(sessionId)}/control`,
    {
      method: "POST",
      body: JSON.stringify({ command }),
      skipCache: true,
    },
  );
}

export function closeRemoteDesktopSession(sessionId: string): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(
    `/api/remote-desktop/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "DELETE",
      skipCache: true,
    },
  );
}

function dispatchSsePayload(rawJson: string, handlers: RemoteDesktopSseHandlers): void {
  if (!rawJson.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const ev = parsed as RemoteDesktopSseEvent;
  if (typeof ev.type !== "string") return;

  handlers.onEvent?.(ev);
  switch (ev.type) {
    case "ice": {
      if (ev.candidate && typeof ev.candidate === "object") {
        handlers.onIce?.(ev.candidate);
      }
      break;
    }
    case "state": {
      handlers.onState?.(ev.state ?? "", ev.detail, ev.permissions);
      break;
    }
    case "displays": {
      if (Array.isArray(ev.displays)) {
        handlers.onDisplays?.(ev.displays, ev.active_display_id ?? ev.activeDisplayId);
      }
      break;
    }
    case "ended": {
      handlers.onEnded?.(ev.reason);
      break;
    }
    case "ping":
    default:
      break;
  }
}

/**
 * Subscribe to the signaling SSE stream for an active Remote Desktop session.
 * Carries JWT authentication in both Authorization header and `?token=` query param
 * for full proxy/server compatibility, and supports clean AbortController teardown.
 */
export function subscribeRemoteDesktopEvents(
  sessionId: string,
  handlers: RemoteDesktopSseHandlers,
  opts?: { signal?: AbortSignal; token?: string },
): () => void {
  const controller = new AbortController();
  let closed = false;

  const onExternalAbort = () => {
    closed = true;
    controller.abort();
  };
  if (opts?.signal) {
    if (opts.signal.aborted) {
      closed = true;
      controller.abort();
      return () => {
        closed = true;
      };
    }
    opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const buildUrl = (jwt: string | null) => {
    const base = getApiBase().replace(/\/+$/, "");
    const query = jwt ? `?token=${encodeURIComponent(jwt)}` : "";
    return `${base}/api/remote-desktop/sessions/${encodeURIComponent(sessionId)}/events${query}`;
  };

  const openStream = async () => {
    try {
      let jwt = opts?.token || _getToken();
      const doFetch = (tok: string | null) => {
        const headers: Record<string, string> = {
          Accept: "text/event-stream",
          "Cache-Control": "no-cache",
        };
        if (tok) headers.Authorization = `Bearer ${tok}`;
        return fetch(buildUrl(tok), {
          method: "GET",
          headers,
          signal: controller.signal,
        });
      };

      let res = await doFetch(jwt);
      if (res.status === 401 && !closed && getStoredRefreshToken()) {
        const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: jwt });
        if (refreshed.status === "refreshed" && refreshed.accessToken) {
          jwt = refreshed.accessToken;
          res = await doFetch(jwt);
        }
      }

      if (closed) return;
      if (!res.ok) {
        throw new Error(`SSE ${res.status}`);
      }
      handlers.onOpen?.();

      const body = res.body;
      if (!body || typeof body.getReader !== "function") {
        return;
      }

      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let dataLines: string[] = [];

      const flushFrame = () => {
        if (dataLines.length === 0) return;
        const payload = dataLines.join("\n");
        dataLines = [];
        dispatchSsePayload(payload, handlers);
      };

      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line === "") {
              flushFrame();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
        if (buffer.startsWith("data:")) {
          dataLines.push(buffer.slice(5).trimStart());
        }
        flushFrame();
      } finally {
        try {
          await reader.cancel();
        } catch {
          // Stream reader already closed or aborted
        }
      }
    } catch (err) {
      if (closed) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (opts?.signal) {
        opts.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  };

  void openStream();

  return () => {
    if (closed) return;
    closed = true;
    if (opts?.signal) {
      opts.signal.removeEventListener("abort", onExternalAbort);
    }
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on teardown
    }
  };
}

export const remoteDesktopApi = {
  getDeviceStatus: getRemoteDesktopDeviceStatus,
  createSession: createRemoteDesktopSession,
  sendOffer: sendRemoteDesktopOffer,
  sendIceCandidate: sendRemoteDesktopIceCandidate,
  sendControl: sendRemoteDesktopControl,
  closeSession: closeRemoteDesktopSession,
  subscribeEvents: subscribeRemoteDesktopEvents,
};
