"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Translations } from "./zh-CN";
import {
  DEFAULT_LOCALE,
  getAllLoadedNamespaceSlices,
  getLoadedNamespaceSlice,
  getLoadedTranslations,
  getNamespaceCacheVersion,
  getSyncTranslations,
  loadI18nNamespace,
  loadTranslations,
  namespaceForSectionKey,
  namespacesForPathname,
  subscribeI18nNamespaceRequest,
  subscribeNamespaceCacheVersion,
  type LazyI18nNamespace,
} from "./loader";
import { I18nContext, createSafeTranslationsProxy, fmt, useI18n, type I18nContextValue } from "./context";
import type { Locale } from "./types";
import { logWebDiag } from "@/lib/diag-log";

export { I18nContext, fmt, useI18n, type I18nContextValue };

export interface I18nProviderProps {
  /** Controlled locale (e.g. from useSyncExternalStore in ClientLayout for zero hydration mismatch). */
  locale?: Locale;
  /** Controlled setter paired with `locale`. */
  onLocaleChange?: (l: Locale) => void;
  /** Initial locale when used uncontrolled. Defaults to "zh-CN". */
  initialLocale?: Locale;
  /** Optional preloaded default dictionary (core or full zh-CN passed synchronously by AuthenticatedAppShell). */
  initialTranslations?: Translations;
  /** Optional raw core object paired with `lazyNamespaces` so heavy slices load on demand per route. */
  coreBaseTranslations?: Record<string, unknown>;
  /** Enable route-driven lazy loading of heavy namespaces (`admin`, `studio`, `memory`, `tasks-plans`). */
  lazyNamespaces?: boolean;
  /** Active pathname used with `lazyNamespaces` to determine which heavy slices to load. */
  pathname?: string | null;
  children: ReactNode;
}

/**
 * Provides active translations with synchronous zh-CN core (or full dictionary in tests)
 * and dynamic on-demand loading + caching for route-specific slices and en-US chunks.
 */
export function I18nProvider({
  locale: controlledLocale,
  onLocaleChange,
  initialLocale = DEFAULT_LOCALE,
  initialTranslations,
  coreBaseTranslations,
  lazyNamespaces = false,
  pathname = null,
  children,
}: I18nProviderProps) {
  const [uncontrolledLocale, setUncontrolledLocale] = useState<Locale>(initialLocale);
  const activeLocale = controlledLocale ?? uncontrolledLocale;

  const [asyncDict, setAsyncDict] = useState<{ locale: Locale; translations: Translations } | null>(() => {
    const cached = getLoadedTranslations(activeLocale);
    if (cached) return { locale: activeLocale, translations: cached };
    if (activeLocale === DEFAULT_LOCALE && initialTranslations) {
      return { locale: DEFAULT_LOCALE, translations: initialTranslations };
    }
    return null;
  });
  const [extraNamespaces, setExtraNamespaces] = useState<LazyI18nNamespace[]>([]);
  // Subscribe directly to module-level namespace cache version so namespaces preloaded
  // outside I18nProvider (e.g. Sidebar hover preloads before pathname switches to /studio)
  // are reflected immediately instead of leaving `t` stuck on a stale memoized snapshot.
  const nsCacheVersion = useSyncExternalStore(
    subscribeNamespaceCacheVersion,
    getNamespaceCacheVersion,
    getNamespaceCacheVersion,
  );

  const handleMissingSection = useCallback((sectionKey: string) => {
    const ns = namespaceForSectionKey(sectionKey);
    if (!ns || getLoadedNamespaceSlice(DEFAULT_LOCALE, ns)) return;
    queueMicrotask(() => {
      void loadI18nNamespace(DEFAULT_LOCALE, ns).catch((err) => {
        logWebDiag("i18n.autoload_namespace_failed", err, { locale: DEFAULT_LOCALE, ns, sectionKey });
      });
    });
  }, []);

  const setLocale = useCallback(
    (next: Locale) => {
      if (onLocaleChange) {
        onLocaleChange(next);
      } else {
        setUncontrolledLocale(next);
      }
      if (!getLoadedTranslations(next)) {
        if (next === DEFAULT_LOCALE && lazyNamespaces && coreBaseTranslations) {
          return;
        }
        void loadTranslations(next).catch((err) => {
          logWebDiag("i18n.preload_locale_failed", err, { locale: next });
        });
      }
    },
    [onLocaleChange, lazyNamespaces, coreBaseTranslations],
  );

  // Listen for imperative namespace requests (e.g. ShareModal opening on /ask needs `studio`).
  useEffect(() => {
    if (!lazyNamespaces) return;
    return subscribeI18nNamespaceRequest((ns) => {
      setExtraNamespaces((prev) => (prev.includes(ns) ? prev : [...prev, ns]));
    });
  }, [lazyNamespaces]);

  // Load full locale dictionary for en-US (or when not using lazy zh-CN core mode).
  useEffect(() => {
    if (getLoadedTranslations(activeLocale)) return;
    if (activeLocale === DEFAULT_LOCALE && lazyNamespaces && coreBaseTranslations) return;
    let cancelled = false;
    loadTranslations(activeLocale)
      .then((translations) => {
        if (!cancelled) {
          setAsyncDict({ locale: activeLocale, translations });
        }
      })
      .catch((err) => {
        logWebDiag("i18n.load_locale_failed", err, { locale: activeLocale });
      });
    return () => {
      cancelled = true;
    };
  }, [activeLocale, lazyNamespaces, coreBaseTranslations]);

  // Load route-specific heavy zh-CN namespaces on demand when running in lazy core mode.
  const requiredNamespaces = useMemo(() => {
    if (!lazyNamespaces) return [];
    const fromRoute = namespacesForPathname(pathname);
    if (extraNamespaces.length === 0) return fromRoute;
    const merged = new Set<LazyI18nNamespace>([...fromRoute, ...extraNamespaces]);
    return [...merged];
  }, [lazyNamespaces, pathname, extraNamespaces]);

  useEffect(() => {
    if (!lazyNamespaces || !coreBaseTranslations || activeLocale !== DEFAULT_LOCALE) return;
    if (getLoadedTranslations(DEFAULT_LOCALE)) return;
    const missing = requiredNamespaces.filter((ns) => !getLoadedNamespaceSlice(DEFAULT_LOCALE, ns));
    if (missing.length === 0) return;
    void Promise.all(missing.map((ns) => loadI18nNamespace(DEFAULT_LOCALE, ns))).catch((err) => {
      logWebDiag("i18n.load_namespace_failed", err, { locale: activeLocale, missing });
    });
  }, [lazyNamespaces, coreBaseTranslations, activeLocale, requiredNamespaces]);

  const cachedFull = getLoadedTranslations(activeLocale);
  const t = useMemo<Translations>(() => {
    if (cachedFull) return cachedFull;
    if (activeLocale === DEFAULT_LOCALE && lazyNamespaces && coreBaseTranslations) {
      // `nsCacheVersion` invalidates this memo whenever ANY lazy namespace slice finishes loading.
      void nsCacheVersion;
      const loadedSlices = getAllLoadedNamespaceSlices(DEFAULT_LOCALE);
      return createSafeTranslationsProxy(
        { ...coreBaseTranslations, ...loadedSlices },
        handleMissingSection,
      );
    }
    if (asyncDict?.locale === activeLocale) return asyncDict.translations;
    if (activeLocale === DEFAULT_LOCALE && initialTranslations) return initialTranslations;
    return getSyncTranslations(activeLocale);
  }, [
    cachedFull,
    activeLocale,
    lazyNamespaces,
    coreBaseTranslations,
    nsCacheVersion,
    handleMissingSection,
    initialTranslations,
    asyncDict,
  ]);

  const value = useMemo<I18nContextValue>(
    () => ({ locale: activeLocale, t, setLocale }),
    [activeLocale, t, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
