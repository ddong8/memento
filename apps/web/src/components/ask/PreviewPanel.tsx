"use client";

// Preview a dev server running on the conversation's device: pick a listening port, load it in a
// sandboxed iframe through /api/preview/t/<token>/, switch Desktop/Tablet/Mobile viewports, and
// toggle Design Mode to click any UI element and feed its DOM/CSS/selector straight back to the agent.
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { formatPickedElementPrompt, type PickedPreviewElement } from "@/lib/ask/git-review";
import { authFetch, getApiBase } from "@/lib/server-endpoint";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

interface Port {
  port: number;
  process: string;
}

type ViewportPreset = "desktop" | "tablet" | "mobile";

const VIEWPORT_WIDTHS: Record<ViewportPreset, string> = {
  desktop: "100%",
  tablet: "768px",
  mobile: "390px",
};

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await authFetch(`${getApiBase()}${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { detail?: string }).detail || res.statusText);
  return data as T;
}

const PREVIEW_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";

function parseHttpOrigin(rawUrl: string, baseHref?: string): string | null {
  try {
    const parsed = baseHref ? new URL(rawUrl, baseHref) : new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Validates that an incoming postMessage event strictly originates from our mounted preview iframe
 * and carries an expected origin (the preview relay origin, same-origin, or the browser-mandated
 * opaque `"null"` origin when the iframe is sandboxed without `allow-same-origin`).
 */
export function isTrustedPreviewMessage(
  event: Pick<MessageEvent, "origin" | "source">,
  frameWindow: Window | null | undefined,
  previewUrl: string,
  currentOrigin: string,
  sandboxAttr: string = PREVIEW_IFRAME_SANDBOX,
): boolean {
  if (!frameWindow || event.source !== frameWindow) return false;
  if (!event.origin) return false;

  const expectedOrigin = parseHttpOrigin(previewUrl, currentOrigin || undefined);
  const safeCurrentOrigin = currentOrigin && currentOrigin !== "null" ? currentOrigin : null;

  if (expectedOrigin && event.origin === expectedOrigin) return true;
  if (safeCurrentOrigin && event.origin === safeCurrentOrigin) return true;

  // A sandboxed iframe without `allow-same-origin` always posts with opaque origin `"null"`.
  // Only accept `"null"` when `event.source === frameWindow` already matched our sandboxed frame.
  const isOpaqueSandboxed = !sandboxAttr.split(/\s+/).includes("allow-same-origin");
  if (isOpaqueSandboxed && event.origin === "null") return true;

  return false;
}

export function PreviewPanel({
  deviceId,
  isZh,
  onSendToAgent,
}: {
  deviceId: string;
  isZh: boolean;
  onSendToAgent?: (prompt: string) => void;
}) {
  const [ports, setPorts] = useState<Port[] | null>(null);
  const [error, setError] = useState("");
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [settledSig, setSettledSig] = useState("");
  const [open, setOpen] = useState<{ port: number; url: string } | null>(null);
  const [frameKey, setFrameKey] = useState(0);
  const [viewport, setViewport] = useState<ViewportPreset>("desktop");
  const [designMode, setDesignMode] = useState(false);
  const [picked, setPicked] = useState<PickedPreviewElement | null>(null);
  const [pickedNote, setPickedNote] = useState("");
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const reqSig = `${deviceId}\0${refreshSeq}`;
  const loading = settledSig !== reqSig;

  useEffect(() => {
    let cancelled = false;
    call<{ ports: Port[] }>(`/api/preview/ports?device_id=${encodeURIComponent(deviceId)}`)
      .then((res) => {
        if (cancelled) return;
        setPorts(res.ports);
        setError("");
      })
      .catch((e) => {
        if (cancelled) return;
        setError((e as Error).message);
        setPorts(null);
      })
      .finally(() => {
        if (!cancelled) setSettledSig(reqSig);
      });
    return () => {
      cancelled = true;
    };
  }, [deviceId, reqSig]);

  const load = useCallback(() => {
    setError("");
    setRefreshSeq((n) => n + 1);
  }, []);

  const syncDesignModeToFrame = useCallback((enabled: boolean) => {
    try {
      // Target iframe is sandboxed without `allow-same-origin` (opaque `"null"` origin), so browsers
      // require `"*"` here; payload contains only a non-sensitive boolean toggle.
      iframeRef.current?.contentWindow?.postMessage({ type: "memento:design-mode", enabled }, "*");
    } catch (err) {
      logWebDiagIfUnexpected("PreviewPanel:PreviewPanel", err);
    }
  }, []);

  useEffect(() => {
    syncDesignModeToFrame(designMode);
  }, [designMode, syncDesignModeToFrame]);

  useEffect(() => {
    if (!open) return;
    const onMessage = (e: MessageEvent) => {
      const data = e.data;
      if (!data || typeof data !== "object" || data.type !== "memento:element-picked") return;
      const frame = iframeRef.current;
      const sandboxAttr = frame?.getAttribute("sandbox") ?? PREVIEW_IFRAME_SANDBOX;
      if (
        !isTrustedPreviewMessage(
          e,
          frame?.contentWindow,
          open.url,
          typeof window !== "undefined" ? window.location.origin : "",
          sandboxAttr,
        )
      ) {
        return;
      }
      setPicked({
        selector: String(data.selector || ""),
        tag: String(data.tag || ""),
        text: String(data.text || ""),
        html: String(data.html || ""),
        styles: (data.styles && typeof data.styles === "object" ? data.styles : {}) as Record<string, string>,
        rect: (data.rect && typeof data.rect === "object" ? data.rect : { x: 0, y: 0, width: 0, height: 0 }) as PickedPreviewElement["rect"],
        pathname: typeof data.pathname === "string" ? data.pathname : undefined,
      });
      setPickedNote("");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [open]);

  const openPort = async (port: number) => {
    try {
      const s = await call<{ url: string }>("/api/preview/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_id: deviceId, port }),
      });
      setPicked(null);
      setDesignMode(false);
      setOpen({ port, url: `${getApiBase()}${s.url}` });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleSendPicked = () => {
    if (!picked || !onSendToAgent) return;
    onSendToAgent(formatPickedElementPrompt(picked, pickedNote, isZh));
    setPicked(null);
    setPickedNote("");
    setDesignMode(false);
  };

  if (open) {
    return (
      <div className="flex flex-col h-full min-h-0" data-testid="preview-frame">
        <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-[var(--aurora-border)] text-[12px] min-w-0 flex-wrap">
          <button
            type="button"
            onClick={() => {
              setDesignMode(false);
              setPicked(null);
              setOpen(null);
            }}
            className="p-1 text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] cursor-pointer"
            aria-label={isZh ? "返回端口列表" : "Back"}
          >
            <Icon name="arrow_left" size={13} />
          </button>
          <span className="font-mono text-[var(--aurora-fg2)] truncate flex-1 min-w-0">localhost:{open.port}</span>

          {/* Viewport presets */}
          <div className="inline-flex items-center rounded-md border border-[var(--aurora-border)] p-0.5 bg-[var(--aurora-surface-mute)]">
            {(["desktop", "tablet", "mobile"] as const).map((vp) => (
              <button
                key={vp}
                type="button"
                onClick={() => setViewport(vp)}
                data-testid={`preview-vp-${vp}`}
                className="px-1.5 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                style={{
                  background: viewport === vp ? "var(--aurora-surface-solid)" : "transparent",
                  color: viewport === vp ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                }}
              >
                {vp === "desktop" ? (isZh ? "桌面" : "Desk") : vp === "tablet" ? (isZh ? "平板" : "Tab") : isZh ? "手机" : "Mob"}
              </button>
            ))}
          </div>

          {/* Design Mode element picker toggle */}
          {onSendToAgent && (
            <button
              type="button"
              data-testid="preview-design-toggle"
              onClick={() => setDesignMode((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11.5px] font-semibold cursor-pointer border transition-colors ${
                designMode
                  ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] border-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)]"
                  : "bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] border-[var(--aurora-border)] hover:text-[var(--aurora-fg1)]"
              }`}
              aria-label={isZh ? "开启后点击页面任意元素，自动提取选择器与样式发给智能体" : "Click any element to send its DOM/CSS to the agent"}
            >
              <Icon name="sparkles" size={11.5} />
              <span>{designMode ? (isZh ? "点选元素中" : "Picking…") : isZh ? "元素拾取" : "Design"}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setFrameKey((k) => k + 1)}
            className="p-1 text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] cursor-pointer"
            aria-label={isZh ? "刷新" : "Reload"}
          >
            <Icon name="refresh" size={13} />
          </button>
          <a
            href={open.url}
            target="_blank"
            rel="noreferrer"
            className="p-1 text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)]"
            aria-label={isZh ? "在新标签页打开" : "Open in a new tab"}
          >
            <Icon name="external_link" size={13} />
          </a>
        </div>

        <div className="flex-1 min-h-0 overflow-auto bg-[var(--aurora-surface-mute)] flex justify-center">
          <iframe
            ref={iframeRef}
            key={frameKey}
            src={open.url}
            title={`localhost:${open.port}`}
            onLoad={() => syncDesignModeToFrame(designMode)}
            style={{ width: VIEWPORT_WIDTHS[viewport], maxWidth: "100%" }}
            className="h-full min-h-[320px] bg-[var(--aurora-surface-solid)] border-0 shadow-sm transition-[width] duration-200"
            sandbox={PREVIEW_IFRAME_SANDBOX}
          />
        </div>

        {picked && onSendToAgent && (
          <div
            data-testid="preview-picked-card"
            className="p-3 border-t border-[var(--aurora-accent)] bg-[var(--aurora-surface-solid)] flex flex-col gap-2 shrink-0"
          >
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="px-1.5 py-0.5 rounded bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] font-mono font-semibold truncate">
                  {picked.selector || `<${picked.tag}>`}
                </span>
                <span className="text-[var(--aurora-fg3)] font-mono shrink-0">
                  {picked.rect.width}×{picked.rect.height}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setPicked(null)}
                className="text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] cursor-pointer"
              >
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={pickedNote}
                onChange={(e) => setPickedNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSendPicked();
                  }
                }}
                placeholder={isZh ? "说明想怎么改这个元素（如：调大间距、改成主色调）…" : "Describe what to change on this element…"}
                className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-[12px] bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
              />
              <button
                type="button"
                onClick={handleSendPicked}
                className="px-3 py-1.5 rounded-lg text-[12px] font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors shrink-0 cursor-pointer"
              >
                {isZh ? "发给智能体改" : "Send to Agent"}
              </button>
            </div>
          </div>
        )}

        <div className="px-3 py-1.5 text-[11px] text-[var(--aurora-fg3)] border-t border-[var(--aurora-border)]">
          {designMode
            ? isZh
              ? "元素拾取已开启：直接点击上方页面中的任意组件，即可将选择器、样式与 HTML 片段发送给智能体修改。"
              : "Design Mode on: click any element above to send its selector, computed styles & HTML to the agent."
            : isZh
              ? "经服务器中转：页面能正常浏览和操作，热更新（WebSocket）不经过中转，改了代码点刷新。"
              : "Relayed through the server: hot reload (WebSocket) isn't, reload after changes."}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 p-3 sm:p-4" data-testid="preview-ports">
      <div className="flex items-center gap-2">
        <div className="text-[12.5px] font-semibold text-[var(--aurora-fg1)] flex-1">
          {isZh ? "这台设备上正在运行的网页服务" : "Web servers running on this device"}
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="p-1 text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] cursor-pointer"
          aria-label={isZh ? "刷新" : "Refresh"}
        >
          <Icon name="refresh" size={14} className={loading ? "animate-spin" : ""} />
        </button>
      </div>
      {error && (
        <div
          className="text-[12.5px] rounded-xl p-3 break-words"
          style={{
            color: "var(--aurora-danger)",
            background: "var(--aurora-danger-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-danger) 30%, transparent)",
          }}
        >
          {error}
        </div>
      )}
      {ports && ports.length === 0 && !error && (
        <div className="text-[12.5px] text-[var(--aurora-fg3)] py-6 text-center leading-relaxed">
          {isZh ? "没有发现开发服务。让智能体或在终端里启动一个（如 npm run dev），再点刷新。" : "No dev server found. Start one (npm run dev), then refresh."}
        </div>
      )}
      {ports && ports.length > 0 && (
        <div className="rounded-xl border border-[var(--aurora-border)] divide-y divide-[var(--aurora-border)] overflow-hidden">
          {ports.map((p) => (
            <button
              key={p.port}
              type="button"
              onClick={() => void openPort(p.port)}
              className="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-[var(--aurora-chip)] cursor-pointer"
            >
              <Icon name="eye" size={14} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
              <span className="font-mono text-[13px] text-[var(--aurora-fg1)]">localhost:{p.port}</span>
              <span className="text-[11.5px] text-[var(--aurora-fg3)] truncate">{p.process}</span>
              <Icon name="chevron_right" size={13} className="ml-auto" style={{ color: "var(--aurora-fg4)" }} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
