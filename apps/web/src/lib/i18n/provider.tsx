"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import zhCN, { type Translations } from "./zh-CN";
import { DEFAULT_LOCALE, getLoadedTranslations, loadTranslations } from "./loader";
import type { Locale } from "./types";
import { logWebDiag } from "@/lib/diag-log";

export interface I18nContextValue {
  locale: Locale;
  t: Translations;
  setLocale: (l: Locale) => void;
}

export const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  t: zhCN,
  setLocale: () => {},
});

export interface I18nProviderProps {
  /** Controlled locale (e.g. from useSyncExternalStore in ClientLayout for zero hydration mismatch). */
  locale?: Locale;
  /** Controlled setter paired with `locale`. */
  onLocaleChange?: (l: Locale) => void;
  /** Initial locale when used uncontrolled. Defaults to "zh-CN". */
  initialLocale?: Locale;
  children: ReactNode;
}

/**
 * Provides active translations with synchronous default zh-CN (zero SSR / first-paint flash)
 * and dynamic on-demand loading + caching for non-default locales (en-US).
 */
export function I18nProvider({
  locale: controlledLocale,
  onLocaleChange,
  initialLocale = DEFAULT_LOCALE,
  children,
}: I18nProviderProps) {
  const [uncontrolledLocale, setUncontrolledLocale] = useState<Locale>(initialLocale);
  const activeLocale = controlledLocale ?? uncontrolledLocale;

  const [asyncDict, setAsyncDict] = useState<{ locale: Locale; translations: Translations } | null>(() => {
    const cached = getLoadedTranslations(activeLocale);
    return cached ? { locale: activeLocale, translations: cached } : null;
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
  const t = cachedNow ?? (asyncDict?.locale === activeLocale ? asyncDict.translations : zhCN);

  const value = useMemo<I18nContextValue>(
    () => ({ locale: activeLocale, t, setLocale }),
    [activeLocale, t, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}

/** Template string interpolation: fmt("Found {count} results", { count: 5 }) */
export function fmt(template: string, vars: Record<string, string | number>): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replace(`{${key}}`, String(value));
  }
  return result;
}
