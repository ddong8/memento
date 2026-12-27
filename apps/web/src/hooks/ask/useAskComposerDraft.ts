"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AskComposerHandle } from "@/components/ask/AskComposer";
import type { CachedAskState } from "@/lib/ask/cache";
import { ASK_DRAFT_STORAGE_KEY } from "@/lib/ask/cache-reset";
import { APP_BACKGROUND_EVENT } from "@/lib/mobile-lifecycle";

export { ASK_DRAFT_STORAGE_KEY };

function readSessionDraft(): string {
  if (typeof window === "undefined") return "";
  try {
    if (typeof sessionStorage === "undefined" || typeof sessionStorage.getItem !== "function") return "";
    return sessionStorage.getItem(ASK_DRAFT_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function writeSessionDraft(val: string): void {
  if (typeof window === "undefined") return;
  try {
    if (typeof sessionStorage === "undefined") return;
    if (val && val.trim().length > 0) {
      sessionStorage.setItem(ASK_DRAFT_STORAGE_KEY, val);
    } else {
      sessionStorage.removeItem(ASK_DRAFT_STORAGE_KEY);
    }
  } catch {
    // Ignore private browsing or storage quota errors
  }
}

function clearSessionDraft(): void {
  if (typeof window === "undefined") return;
  try {
    if (typeof sessionStorage === "undefined" || typeof sessionStorage.removeItem !== "function") return;
    sessionStorage.removeItem(ASK_DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Manages the isolated AskComposer handle, module-cache draft mirroring,
 * background sessionStorage backup (surviving iOS background termination),
 * and cross-component `memento_fill_input` events without re-rendering AskPage on keystrokes.
 */
export function useAskComposerDraft(params: {
  getAskCache: () => CachedAskState | null;
  onAutoSubmit: (text: string) => void;
}) {
  const { getAskCache, onAutoSubmit } = params;
  const composerRef = useRef<AskComposerHandle>(null);
  const [initialInput] = useState<string>(() => {
    const cached = getAskCache()?.input;
    if (cached) return cached;
    return readSessionDraft();
  });
  const inputCacheRef = useRef<string>(initialInput);
  const onAutoSubmitRef = useRef(onAutoSubmit);
  useLayoutEffect(() => {
    onAutoSubmitRef.current = onAutoSubmit;
  });

  const syncInputCache = useCallback(
    (val: string) => {
      inputCacheRef.current = val;
      const cache = getAskCache();
      if (cache) cache.input = val;
      if (!val || !val.trim()) {
        clearSessionDraft();
      }
    },
    [getAskCache],
  );

  const setInput = useCallback(
    (next: string | ((prev: string) => string)) => {
      if (composerRef.current) {
        composerRef.current.setValue(next);
        if (typeof next === "string" && !next.trim()) {
          inputCacheRef.current = next;
          const cache = getAskCache();
          if (cache) cache.input = next;
          clearSessionDraft();
        }
        return;
      }
      const resolved = typeof next === "function" ? next(inputCacheRef.current) : next;
      inputCacheRef.current = resolved;
      const cache = getAskCache();
      if (cache) cache.input = resolved;
      if (!resolved || !resolved.trim()) {
        clearSessionDraft();
      }
    },
    [getAskCache],
  );

  // Persist non-empty draft to sessionStorage when entering background so iOS WebView eviction
  // never loses half-typed prompts; cleared automatically when input is emptied or submitted.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const persistDraft = () => {
      const current = composerRef.current ? composerRef.current.getValue() : inputCacheRef.current;
      if (current && current.trim().length > 0) {
        writeSessionDraft(current);
      } else {
        clearSessionDraft();
      }
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        persistDraft();
      }
    };
    window.addEventListener(APP_BACKGROUND_EVENT, persistDraft);
    window.addEventListener("pagehide", persistDraft);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      window.removeEventListener(APP_BACKGROUND_EVENT, persistDraft);
      window.removeEventListener("pagehide", persistDraft);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleFillInput = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: unknown; autoSubmit?: unknown } | undefined>).detail;
      const text = detail?.text;
      const autoSubmit = Boolean(detail?.autoSubmit);
      if (typeof text === "string" && text.trim()) {
        setInput(text);
        if (autoSubmit) {
          setTimeout(() => {
            onAutoSubmitRef.current(text);
          }, 60);
        } else {
          composerRef.current?.focus();
        }
      }
    };
    window.addEventListener("memento_fill_input", handleFillInput);
    return () => window.removeEventListener("memento_fill_input", handleFillInput);
  }, [setInput]);

  return {
    composerRef,
    initialInput,
    inputCacheRef,
    syncInputCache,
    setInput,
  };
}
