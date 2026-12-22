"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import zhCNPublic from "./zh-CN-public";
import type { Translations } from "./zh-CN";
import type { Locale } from "./types";
import {
  DEFAULT_LOCALE,
  I18nContext,
  createSafeTranslationsProxy,
  defaultPublicTranslations,
  type I18nContextValue,
} from "./context";
import { logWebDiag } from "@/lib/diag-log";

type PartialDict = Record<string, unknown>;

const publicCache = new Map<string, Translations>([[`${DEFAULT_LOCALE}:base`, defaultPublicTranslations]]);
const inflightPublicLoads = new Map<string, Promise<Translations>>();

function cacheKey(locale: Locale, includeShare: boolean): string {
  return `${locale}:${includeShare ? "share" : "base"}`;
}

function loadPublicBundle(locale: Locale, includeShare: boolean): Promise<Translations> {
  const key = cacheKey(locale, includeShare);
  const cached = publicCache.get(key);
  if (cached) return Promise.resolve(cached);

  const pending = inflightPublicLoads.get(key);
  if (pending) return pending;

  const promise = (async () => {
    const baseDict: PartialDict =
      locale === "en-US"
        ? ((await import("./en-US-public")).default as unknown as PartialDict)
        : (zhCNPublic as unknown as PartialDict);

    if (!includeShare) {
      const wrapped = createSafeTranslationsProxy(baseDict);
      publicCache.set(key, wrapped);
      return wrapped;
    }

    const studioSlice =
      locale === "en-US"
        ? ((await import("./en-US/studio")).default as unknown as PartialDict)
        : ((await import("./zh-CN/studio")).default as unknown as PartialDict);

    const merged = createSafeTranslationsProxy({ ...baseDict, ...studioSlice });
    publicCache.set(key, merged);
    return merged;
  })()
    .catch((err) => {
      throw err;
    })
    .finally(() => {
      inflightPublicLoads.delete(key);
    });

  inflightPublicLoads.set(key, promise);
  return promise;
}

export interface PublicI18nProviderProps {
  locale?: Locale;
  onLocaleChange?: (l: Locale) => void;
  initialLocale?: Locale;
  /** Load the share slice (`t.share`) on demand for `/s/*` public share pages. */
  includeShare?: boolean;
  children: ReactNode;
}

/**
 * Lightweight I18nProvider for public/unauthenticated routes (`/`, `/auth/*`, `/privacy`, `/support`, `/s/*`).
 * Ships ONLY `zh-CN/common` + `zh-CN/landing` synchronously (~20KB vs ~117KB full dictionary),
 * preserving zero-flash SSR + hydration while keeping heavy authenticated namespaces out of public bundles.
 */
export function PublicI18nProvider({
  locale: controlledLocale,
  onLocaleChange,
  initialLocale = DEFAULT_LOCALE,
  includeShare = false,
  children,
}: PublicI18nProviderProps) {
  const [uncontrolledLocale, setUncontrolledLocale] = useState<Locale>(initialLocale);
  const activeLocale = controlledLocale ?? uncontrolledLocale;
  const activeKey = cacheKey(activeLocale, includeShare);

  const [asyncDict, setAsyncDict] = useState<{ key: string; translations: Translations } | null>(() => {
    const cached = publicCache.get(activeKey);
    return cached ? { key: activeKey, translations: cached } : null;
  });

  const setLocale = useCallback(
    (next: Locale) => {
      if (onLocaleChange) {
        onLocaleChange(next);
      } else {
        setUncontrolledLocale(next);
      }
      const nextKey = cacheKey(next, includeShare);
      if (!publicCache.has(nextKey)) {
        void loadPublicBundle(next, includeShare).catch((err) => {
          logWebDiag("i18n.preload_public_locale_failed", err, { locale: next, includeShare });
        });
      }
    },
    [onLocaleChange, includeShare],
  );

  useEffect(() => {
    if (publicCache.has(activeKey)) return;
    let cancelled = false;
    loadPublicBundle(activeLocale, includeShare)
      .then((translations) => {
        if (!cancelled) {
          setAsyncDict({ key: activeKey, translations });
        }
      })
      .catch((err) => {
        logWebDiag("i18n.load_public_locale_failed", err, { locale: activeLocale, includeShare });
      });
    return () => {
      cancelled = true;
    };
  }, [activeKey, activeLocale, includeShare]);

  const cachedNow = publicCache.get(activeKey);
  const t =
    cachedNow ??
    (asyncDict?.key === activeKey
      ? asyncDict.translations
      : publicCache.get(cacheKey(activeLocale, false)) ?? defaultPublicTranslations);

  const value = useMemo<I18nContextValue>(
    () => ({ locale: activeLocale, t, setLocale }),
    [activeLocale, t, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
