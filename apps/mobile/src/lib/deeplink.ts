import { logMobileDiagIfUnexpected } from "./diag-log";

type DeepLinkListener = (targetPath: string) => void;
type PairingLinkListener = (rawUrl: string) => void;

let pendingDeepLinkTarget: string | null = null;
let pendingPairingLink: string | null = null;
const listeners = new Set<DeepLinkListener>();
const pairingListeners = new Set<PairingLinkListener>();

export function isPairingDeepLink(rawUrl?: string | null): boolean {
  if (!rawUrl) return false;
  return /^(?:memento|com\.ihasy\.memento):\/\/pair(?:[/?#]|$)/i.test(rawUrl.trim());
}

export function emitPairingDeepLink(rawUrl?: string | null): boolean {
  if (!rawUrl || !isPairingDeepLink(rawUrl)) return false;
  const clean = rawUrl.trim();
  if (pairingListeners.size > 0) {
    for (const listener of pairingListeners) {
      listener(clean);
    }
  } else {
    pendingPairingLink = clean;
  }
  return true;
}

export function subscribePairingDeepLink(listener: PairingLinkListener): () => void {
  pairingListeners.add(listener);
  if (pendingPairingLink) {
    const val = pendingPairingLink;
    pendingPairingLink = null;
    listener(val);
  }
  return () => {
    pairingListeners.delete(listener);
  };
}

/**
 * Normalize any incoming deep link URL (from Dynamic Island widgetURL, custom scheme, or push notification)
 * into a clean internal web path such as `/ask?id=<uuid>&scroll=bottom`.
 */
export function normalizeDeepLinkTarget(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  let target = rawUrl.trim();
  if (!target) return null;

  // 1. Handle query-wrapped root deep links: memento:///?target=%2Fask%3Fid%3D... or /?target=...
  const targetParamMatch = target.match(/[?&]target=([^&#]+)/i);
  if (targetParamMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(targetParamMatch[1]).trim();
      if (decoded) {
        return decoded.startsWith("/") || decoded.startsWith("http") ? decoded : `/${decoded}`;
      }
    } catch (err) {
      logMobileDiagIfUnexpected("deeplink.decode_target", err);
    }
  }

  // 2. Strip custom URL schemes: memento://ask?id=... -> /ask?id=...
  if (/^(?:memento|com\.ihasy\.memento):\/\//i.test(target)) {
    target = target.replace(/^(?:memento|com\.ihasy\.memento):\/+/i, "/");
  }

  if (!target || target === "/" || /^\/?(?:index|\+not-found)(?:[/?#]|$)/i.test(target)) {
    return null;
  }

  if (!target.startsWith("/") && !target.startsWith("http")) {
    target = `/${target}`;
  }

  return target;
}

export interface DeepLinkAction {
  action?: "cancel" | string;
  conversationId?: string;
  targetPath?: string;
}

/** Write/destructive deep-link actions that MUST prompt explicit user confirmation before executing. */
export const CONFIRMABLE_DEEPLINK_ACTIONS = new Set<string>(["cancel", "stop", "delete"]);

export function requiresDeepLinkActionConfirmation(action: DeepLinkAction | null | undefined): boolean {
  if (!action?.action) return false;
  return CONFIRMABLE_DEEPLINK_ACTIONS.has(action.action.toLowerCase());
}

export function buildDeepLinkActionConfirmPrompt(action: DeepLinkAction): {
  title: string;
  message: string;
  confirmText: string;
  cancelText: string;
} {
  if (action.action === "cancel" || action.action === "stop") {
    return {
      title: "确认停止当前任务？",
      message: "收到外部链接请求停止正在运行的智能体任务。请确认是否立即终止该任务？",
      confirmText: "停止任务",
      cancelText: "继续运行",
    };
  }
  return {
    title: "确认执行链接操作？",
    message: `外部链接请求执行操作（${action.action || "未知"}），是否继续？`,
    confirmText: "确认执行",
    cancelText: "取消",
  };
}

export const DEEPLINK_DEDUPE_TTL_MS = 1_500;

/**
 * Deduplicates identical deep links delivered back-to-back by both Expo Router `+native-intent`
 * and React Native `Linking` (`getInitialURL` / `url` listener) within a short TTL window.
 */
export function createDeepLinkDeduper(ttlMs = DEEPLINK_DEDUPE_TTL_MS, now: () => number = Date.now) {
  const recent = new Map<string, number>();
  return {
    isDuplicate(rawUrl?: string | null): boolean {
      const key = normalizeDeepLinkTarget(rawUrl) ?? (rawUrl?.trim() || "");
      if (!key) return false;
      const t = now();
      for (const [k, ts] of recent.entries()) {
        if (t - ts >= ttlMs) recent.delete(k);
      }
      const prev = recent.get(key);
      if (prev !== undefined && t - prev < ttlMs) {
        return true;
      }
      recent.set(key, t);
      return false;
    },
    clear(): void {
      recent.clear();
    },
  };
}

function safeDecodeUriComponentOnce(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    logMobileDiagIfUnexpected("deeplink.decode_param", err);
    return raw;
  }
}

export function parseDeepLinkAction(rawUrl?: string | null): DeepLinkAction | null {
  if (!rawUrl) return null;
  const normalized = normalizeDeepLinkTarget(rawUrl);
  const source = normalized || rawUrl.trim();
  const actionMatch = source.match(/[?&]action=([^&#]+)/i);
  const idMatch = source.match(/[?&](?:conversationId|id)=([^&#]+)/i);
  if (!actionMatch && !idMatch) return null;
  const decodedAction = safeDecodeUriComponentOnce(actionMatch?.[1])?.toLowerCase();
  const decodedId = safeDecodeUriComponentOnce(idMatch?.[1]);
  return {
    action: decodedAction,
    conversationId: decodedId,
    targetPath: normalized || undefined,
  };
}

export function emitDeepLinkTarget(rawUrl?: string | null): string | null {
  if (isPairingDeepLink(rawUrl)) {
    emitPairingDeepLink(rawUrl);
    return null;
  }
  const normalized = normalizeDeepLinkTarget(rawUrl);
  if (!normalized || /^\/login(?:[/?#]|$)/i.test(normalized)) {
    return null;
  }
  if (listeners.size > 0) {
    for (const listener of listeners) {
      listener(normalized);
    }
  } else {
    pendingDeepLinkTarget = normalized;
  }
  return normalized;
}

export function subscribeDeepLinkTarget(listener: DeepLinkListener): () => void {
  listeners.add(listener);
  if (pendingDeepLinkTarget) {
    const val = pendingDeepLinkTarget;
    pendingDeepLinkTarget = null;
    listener(val);
  }
  return () => {
    listeners.delete(listener);
  };
}
