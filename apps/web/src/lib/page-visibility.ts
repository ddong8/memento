/**
 * Keeps `data-page-hidden="1"` synchronized with `document.visibilityState === "hidden"` on `<html>`
 * so CSS rules can pause infinite animations while the tab or WebView is hidden.
 */
export function syncPageHiddenAttribute(doc?: Document): boolean {
  const target = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!target?.documentElement) return false;
  const hidden = target.visibilityState === "hidden";
  if (hidden) {
    target.documentElement.setAttribute("data-page-hidden", "1");
  } else {
    target.documentElement.removeAttribute("data-page-hidden");
  }
  return hidden;
}

export function bindPageVisibilityAttribute(doc?: Document): () => void {
  const target = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!target?.documentElement) return () => {};
  const onVisibilityChange = () => {
    syncPageHiddenAttribute(target);
  };
  syncPageHiddenAttribute(target);
  target.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    target.removeEventListener("visibilitychange", onVisibilityChange);
    target.documentElement.removeAttribute("data-page-hidden");
  };
}
