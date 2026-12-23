// What the page hangs on window for the native shells (React Native WebView on phones, Electron on desktop) and
// for its own parts to reach each other. Typed here so callers don't need `window as any` or `window as unknown as ...`.

interface Window {
  mementoDesktop?: import("@/lib/desktop").MementoDesktop;
  ReactNativeWebView?: { postMessage(message: string): void };
  __memento_client_push?: (path: string) => void;
  __memento_open_chat?: (id: string, options?: { force?: boolean }) => void;
  __memento_navigate?: (url: string) => void;
  __memento_haptic?: (style: string) => void;
  __memento_stop_task?: (convId?: string) => void;
}
