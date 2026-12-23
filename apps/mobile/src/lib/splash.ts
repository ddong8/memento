import * as SplashScreen from "expo-splash-screen";

/** Safety ceiling so the native splash screen can never hang indefinitely on dead networks. */
export const SPLASH_FALLBACK_HIDE_MS = 3_500;

let splashHidden = false;
let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Keep the native splash screen visible until the WebView finishes its initial load
 * or the app navigates to the native login screen. Call at module top level in `_layout.tsx`.
 */
export function preventSplashAutoHide(): void {
  try {
    SplashScreen.setOptions?.({ duration: 280, fade: true });
  } catch {
    // Older native runtimes or minimal test mocks without setOptions fall back cleanly.
  }
  void SplashScreen.preventAutoHideAsync().catch(() => undefined);
}

/** Idempotently hide the native splash screen and cancel any pending fallback timer. */
export function hideSplashOnce(): void {
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (splashHidden) return;
  splashHidden = true;
  void SplashScreen.hideAsync().catch(() => undefined);
}

/**
 * Arm a one-shot fallback timer so the splash screen is guaranteed to dismiss even if the
 * initial network request stalls. Returns a cleanup callback for React effect teardown.
 */
export function armSplashFallbackTimer(timeoutMs = SPLASH_FALLBACK_HIDE_MS): () => void {
  if (splashHidden) return () => {};
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
  }
  fallbackTimer = setTimeout(() => {
    fallbackTimer = null;
    hideSplashOnce();
  }, timeoutMs);
  return () => {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };
}

/** @internal Exposed for unit tests to reset module-level splash state. */
export function resetSplashControllerForTest(): void {
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  splashHidden = false;
}
