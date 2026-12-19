import { logWebDiagIfUnexpected } from "@/lib/diag-log";
/**
 * Cross-browser & Chinese Super-App WebView (WeChat iOS WKWebView, Android WeChat XWeb/X5,
 * QQ, DingTalk, Safari, Chrome, Firefox) inline video compatibility helpers.
 */

export const INLINE_VIDEO_ATTRS: Record<string, string> = {
  "webkit-playsinline": "true",
  "x5-playsinline": "true",
  "x5-video-player-type": "h5-page",
  "x5-video-player-fullscreen": "true",
  "x5-video-orientation": "portraint",
  "x-webkit-airplay": "allow",
};

/**
 * Explicitly sets vendor inline playback attributes on the real DOM element so
 * React never strips non-standard attributes needed by WeChat iOS/Android WebViews.
 */
export function applyInlineVideoAttributes(el: HTMLVideoElement | null): void {
  if (!el) return;
  el.playsInline = true;
  el.setAttribute("playsinline", "true");
  for (const [key, value] of Object.entries(INLINE_VIDEO_ATTRS)) {
    el.setAttribute(key, value);
  }
}

/**
 * Forces iOS WebKit / WeChat WKWebView to decode and paint the first frame
 * when no poster image is supplied, preventing a solid black box.
 */
export function appendIosFirstFrameHash(url: string): string {
  if (!url || url.includes("#") || url.startsWith("blob:") || url.startsWith("data:")) {
    return url;
  }
  return `${url}#t=0.001`;
}

interface WeixinBridge {
  invoke?: (api: string, params: Record<string, unknown>, cb: () => void) => void;
}

/**
 * Triggers a WeChat JSBridge playback retry if running inside WeChat's embedded browser
 * where a programmatic play() after source fallback needs the bridge gesture context.
 */
export function tryWeixinBridgePlay(el: HTMLVideoElement): boolean {
  if (typeof window === "undefined") return false;
  const bridge = (window as unknown as { WeixinJSBridge?: WeixinBridge }).WeixinJSBridge;
  if (!bridge || typeof bridge.invoke !== "function") return false;
  try {
    bridge.invoke("getNetworkType", {}, () => {
      const p = el.play();
      if (p && typeof p.catch === "function") {
        p.catch((err) => { logWebDiagIfUnexpected("video-compat:tryWeixinBridgePlay", err); });
      }
    });
    return true;
  } catch {
    return false;
  }
}
