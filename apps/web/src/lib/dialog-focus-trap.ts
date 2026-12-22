"use client";

import { useEffect, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "object",
  "embed",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.tabIndex < 0) return false;
    // Skip elements hidden via CSS display:none / visibility:hidden
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  });
}

/**
 * Lightweight zero-dependency keyboard focus trap for modal dialogs & drawers:
 * 1) Remembers previously focused element on open and restores focus on close.
 * 2) Moves initial focus inside the container if focus is currently outside.
 * 3) Loops Tab / Shift+Tab within the container's focusable elements.
 */
export function useDialogFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  options?: { autoFocus?: boolean },
): void {
  const autoFocus = options?.autoFocus ?? true;

  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const focusContainerIfNeeded = () => {
      const root = containerRef.current;
      if (!root) return;
      const activeEl = document.activeElement;
      if (activeEl && root.contains(activeEl)) return;
      const focusables = getFocusableElements(root);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        if (!root.hasAttribute("tabindex")) root.setAttribute("tabindex", "-1");
        root.focus({ preventScroll: true });
      }
    };

    let rafId: number | null = null;
    if (autoFocus) {
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(focusContainerIfNeeded);
      } else {
        focusContainerIfNeeded();
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const root = containerRef.current;
      if (!root) return;
      const focusables = getFocusableElements(root);
      if (focusables.length === 0) {
        e.preventDefault();
        if (!root.hasAttribute("tabindex")) root.setAttribute("tabindex", "-1");
        root.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const current = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!current || current === first || !root.contains(current)) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (!current || current === last || !root.contains(current)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      document.removeEventListener("keydown", onKeyDown, true);
      if (prevFocused && prevFocused.isConnected) {
        try {
          prevFocused.focus({ preventScroll: true });
        } catch {
          // Element may have become unfocusable after unmount/disable
        }
      }
    };
  }, [containerRef, active, autoFocus]);
}
