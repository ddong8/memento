import type { MutableRefObject } from "react";

export const DEFAULT_PROGRAMMATIC_SCROLL_GUARD_MS = 140;

const elementGuardUntil = new WeakMap<HTMLElement, number>();
const elementProgrammaticTop = new WeakMap<HTMLElement, number>();

/**
 * Records a short guard window after programmatic scrollTop writes so asynchronous `scroll`
 * events emitted by the browser/WebView do not falsely trip `userScrolledAwayRef`.
 */
export function markProgrammaticScroll(
  el: HTMLElement | null | undefined,
  guardRef?: MutableRefObject<number> | null,
  windowMs = DEFAULT_PROGRAMMATIC_SCROLL_GUARD_MS,
): number {
  const until = Date.now() + Math.max(0, windowMs);
  if (guardRef && until > guardRef.current) {
    guardRef.current = until;
  }
  if (el) {
    const prev = elementGuardUntil.get(el) ?? 0;
    if (until > prev) {
      elementGuardUntil.set(el, until);
    }
  }
  return until;
}

/** Records the resulting scrollTop after a programmatic scroll so subsequent upward drags compare accurately. */
export function recordProgrammaticScrollTop(el: HTMLElement | null | undefined, scrollTop: number): void {
  if (!el) return;
  elementProgrammaticTop.set(el, scrollTop);
}

export function consumeProgrammaticScrollTop(el: HTMLElement | null | undefined): number | undefined {
  if (!el) return undefined;
  const val = elementProgrammaticTop.get(el);
  if (val !== undefined) {
    elementProgrammaticTop.delete(el);
  }
  return val;
}

export function isProgrammaticScrollActive(
  el: HTMLElement | null | undefined,
  guardRef?: MutableRefObject<number> | null,
  now = Date.now(),
): boolean {
  const refUntil = guardRef ? guardRef.current : 0;
  const elUntil = el ? (elementGuardUntil.get(el) ?? 0) : 0;
  return now < Math.max(refUntil, elUntil);
}
