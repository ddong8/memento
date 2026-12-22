"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Translations } from "./zh-CN";
import { DEFAULT_LOCALE, getLoadedTranslations, getSyncTranslations, loadTranslations } from "./loader";
import { I18nContext, fmt, useI18n, type I18nContextValue } from "./context";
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
  /** Optional preloaded default dictionary (passed synchronously by AuthenticatedAppShell). */
  initialTranslations?: Translations;
  children: ReactNode;
}

/**
 * Provides active full translations with synchronous zh-CN when preloaded (AuthenticatedAppShell / tests)
 * and dynamic on-demand loading + caching for full zh-CN / en-US chunks.
 */
export function I18nProvider({
  locale: controlledLocale,
  onLocaleChange,
  initialLocale = DEFAULT_LOCALE,
  initialTranslations,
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

  const setLocale = useCallback(
    (next: Locale) => {
      if (onLocaleChange) {
        onLocaleChange(next);
      } else {
        setUncontrolledLocale(next);
      }
      if (!getLoadedTranslations(next)) {
        void loadTranslations(next).catch((err) => {
          logWebDiag("i18n.preload_locale_failed", err, { locale: next });
        });
      }
    },
    [onLocaleChange],
  );

  useEffect(() => {
    if (getLoadedTranslations(activeLocale)) return;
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
  }, [activeLocale]);

  const cachedNow = getLoadedTranslations(activeLocale);
  const t =
    cachedNow ??
    (asyncDict?.locale === activeLocale
      ? asyncDict.translations
      : activeLocale === DEFAULT_LOCALE && initialTranslations
        ? initialTranslations
        : getSyncTranslations(activeLocale));

  const value = useMemo<I18nContextValue>(
    () => ({ locale: activeLocale, t, setLocale }),
    [activeLocale, t, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
