"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AskComposerHandle } from "@/components/ask/AskComposer";
import type { CachedAskState } from "@/lib/ask/cache";

/**
 * Manages the isolated AskComposer handle, module-cache draft mirroring,
 * and cross-component `memento_fill_input` events without re-rendering AskPage on keystrokes.
 */
export function useAskComposerDraft(params: {
  getAskCache: () => CachedAskState | null;
  onAutoSubmit: (text: string) => void;
}) {
  const { getAskCache, onAutoSubmit } = params;
  const composerRef = useRef<AskComposerHandle>(null);
  const [initialInput] = useState<string>(() => getAskCache()?.input || "");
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
    },
    [getAskCache],
  );

  const setInput = useCallback(
    (next: string | ((prev: string) => string)) => {
      if (composerRef.current) {
        composerRef.current.setValue(next);
        return;
      }
      const resolved = typeof next === "function" ? next(inputCacheRef.current) : next;
      inputCacheRef.current = resolved;
      const cache = getAskCache();
      if (cache) cache.input = resolved;
    },
    [getAskCache],
  );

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
