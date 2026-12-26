import type { BrowserWindow, Details } from "electron";
import { logDesktopDiagIfUnexpected } from "../diag-log";
import { CLEAR_CACHE_TIMEOUT_MS } from "./constants";
import type { BlankDomSnapshot } from "./types";

export const BLANK_DOM_PROBE_SCRIPT = `(() => {
  try {
    const readyState = String(document.readyState || "");
    const shellEl = document.querySelector('[data-memento-shell]');
    const hasShell = Boolean(shellEl);
    const shellState = shellEl && typeof shellEl.getAttribute === "function" ? String(shellEl.getAttribute('data-memento-shell') || "") : "";
    const hasBusy = Boolean(document.querySelector('[aria-busy="true"], [role="progressbar"]'));
    const rawText = (document.body && (document.body.innerText || document.body.textContent)) || "";
    const textLen = rawText.trim().length;
    let elementCount = 0;
    if (readyState === "complete" && !hasShell && !hasBusy && textLen === 0 && document.body) {
      const candidates = document.body.querySelectorAll('canvas,svg,img,video,iframe,input,textarea,button,a,main > *');
      for (let nodeIndex = 0; nodeIndex < candidates.length; nodeIndex++) {
        const element = candidates[nodeIndex];
        if (!element || typeof element.getBoundingClientRect !== "function") continue;
        const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(element) : null;
        if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          elementCount++;
          break;
        }
      }
    }
    return { readyState, hasShell, shellState, textLen, elementCount, hasBusy };
  } catch {
    return null;
  }
})()`;

/**
 * Returns true when the interior 80%x80% of a captured BGRA compositor bitmap is 100% uniform
 * single-color (e.g. a pure white `#FFFFFF` or solid backdrop slab dropped by macOS Metal/Skia Graphite
 * even while the DOM is intact). Samples a sparse ~20x20 grid (<0.05ms) and returns false on any variance.
 */
export function isUniformSolidBitmap(
  bitmap: Uint8Array | Buffer | null | undefined,
  width: number,
  height: number,
  tolerance = 2,
): boolean {
  if (!bitmap || width < 16 || height < 16) return false;
  const expectedBytes = width * height * 4;
  if (bitmap.length < expectedBytes) return false;

  const startX = Math.max(1, Math.floor(width * 0.1));
  const endX = Math.min(width - 2, Math.floor(width * 0.9));
  const startY = Math.max(1, Math.floor(height * 0.1));
  const endY = Math.min(height - 2, Math.floor(height * 0.9));
  if (endX <= startX || endY <= startY) return false;

  const stepX = Math.max(1, Math.floor((endX - startX) / 19));
  const stepY = Math.max(1, Math.floor((endY - startY) / 19));

  const baseIdx = (startY * width + startX) * 4;
  const b0 = bitmap[baseIdx]!;
  const g0 = bitmap[baseIdx + 1]!;
  const r0 = bitmap[baseIdx + 2]!;

  for (let sampleY = startY; sampleY <= endY; sampleY += stepY) {
    const rowOffset = sampleY * width;
    for (let sampleX = startX; sampleX <= endX; sampleX += stepX) {
      const idx = (rowOffset + sampleX) * 4;
      if (
        Math.abs(bitmap[idx]! - b0) > tolerance ||
        Math.abs(bitmap[idx + 1]! - g0) > tolerance ||
        Math.abs(bitmap[idx + 2]! - r0) > tolerance
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Returns true when a Chromium child process exit reason represents an abnormal termination (ignores clean-exit). */
export function isAbnormalChildProcessReason(reason: string | undefined | null): boolean {
  return typeof reason === "string" && reason.length > 0 && reason !== "clean-exit";
}

/** Returns true when a `child-process-gone` event represents an abnormal GPU process crash/exit. */
export function isAbnormalGpuProcessGone(details: Pick<Details, "type" | "reason"> | null | undefined): boolean {
  return Boolean(details && details.type === "GPU" && isAbnormalChildProcessReason(details.reason));
}

export function isBlankOrEmptyUrl(url: string | undefined | null): boolean {
  const trimmed = (url ?? "").trim();
  return trimmed.length === 0 || trimmed === "about:blank";
}

export function isBlankDomSnapshot(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object") return false;
  const candidate = snapshot as Partial<BlankDomSnapshot>;
  return (
    candidate.readyState === "complete" &&
    candidate.hasShell === false &&
    candidate.hasBusy === false &&
    typeof candidate.textLen === "number" &&
    candidate.textLen === 0 &&
    typeof candidate.elementCount === "number" &&
    candidate.elementCount === 0
  );
}

export async function clearSessionCacheBestEffort(
  win: BrowserWindow,
  timeoutMs = CLEAR_CACHE_TIMEOUT_MS,
): Promise<void> {
  if (win.isDestroyed()) return;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed()) return;
  const session = wc.session;
  if (!session || typeof session.clearCache !== "function") return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.resolve(session.clearCache()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.clear_cache", err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function probeRendererResponsive(
  webContents: Pick<Electron.WebContents, "executeJavaScript">,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      webContents.executeJavaScript("1"),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return res === 1;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function probeDomBlankSnapshot(
  webContents: Pick<Electron.WebContents, "executeJavaScript">,
  timeoutMs: number,
): Promise<BlankDomSnapshot | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await Promise.race([
      webContents.executeJavaScript(BLANK_DOM_PROBE_SCRIPT),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (!result || typeof result !== "object") return null;
    return result as BlankDomSnapshot;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface CompositorCaptureWebContentsLike {
  capturePage?: () => Promise<{
    isEmpty?: () => boolean;
    getSize?: () => { width: number; height: number };
    toBitmap?: () => Buffer;
  }>;
}

export interface CompositorUniformCapture {
  uniform: boolean;
  width: number;
  height: number;
}

export async function captureCompositorUniformFrame(
  webContents: CompositorCaptureWebContentsLike,
  timeoutMs: number,
): Promise<CompositorUniformCapture | null> {
  if (typeof webContents.capturePage !== "function") return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const image = await Promise.race([
      webContents.capturePage(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (!image || (typeof image.isEmpty === "function" && image.isEmpty())) return null;
    if (typeof image.getSize !== "function" || typeof image.toBitmap !== "function") return null;
    const { width, height } = image.getSize();
    if (width < 16 || height < 16) return null;
    const bitmap = image.toBitmap();
    return { uniform: isUniformSolidBitmap(bitmap, width, height), width, height };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
