"use client";

import { createContext, useContext } from "react";
import zhCNPublic from "./zh-CN-public";
import type { Translations } from "./zh-CN";
import type { Locale } from "./types";

export const DEFAULT_LOCALE: Locale = "zh-CN";

export const LOCALE_META: Record<Locale, { label: string }> = {
  "zh-CN": { label: "中文" },
  "en-US": { label: "English" },
};

export const SUPPORTED_LOCALES: readonly Locale[] = ["zh-CN", "en-US"] as const;

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(LOCALE_META, value);
}

const EMPTY_SECTION_PROXY: Record<string, string> = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "toJSON") return () => ({});
      return "";
    },
  },
);

/**
 * Wraps a partial (public-only or lazy-core) translation dictionary so any accidental mid-load access
 * to an unloaded namespace (e.g. `t.studio.tabStoryboard` or `t.share.loadingShare`) safely returns an
 * empty string rather than throwing `Cannot read properties of undefined` or passing a Proxy to React JSX.
 * When `onMissingSection` is provided, accessing an unloaded top-level section key automatically triggers
 * on-demand loading so no page or modal can ever remain stuck on empty labels.
 */
export function createSafeTranslationsProxy(
  partial: Record<string, unknown>,
  onMissingSection?: (prop: string) => void,
): Translations {
  return new Proxy(partial as unknown as Translations, {
    get(target, prop, receiver) {
      if (prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (typeof prop === "symbol") return undefined;
      if (prop === "toJSON") return () => partial;
      if (typeof prop === "string" && onMissingSection) {
        onMissingSection(prop);
      }
      return EMPTY_SECTION_PROXY;
    },
  });
}

export const defaultPublicTranslations: Translations = createSafeTranslationsProxy(
  zhCNPublic as unknown as Record<string, unknown>,
);

export interface I18nContextValue {
  locale: Locale;
  t: Translations;
  setLocale: (l: Locale) => void;
}

const DEFAULT_I18N_CONTEXT: I18nContextValue = {
  locale: DEFAULT_LOCALE,
  t: defaultPublicTranslations,
  setLocale: () => {},
};

let registeredFullZhCN: Translations | null = null;
let testFallbackContext: I18nContextValue | null = null;

/**
 * Registers the full zh-CN dictionary once loaded (by AuthenticatedAppShell in production,
 * or by any test importing `@/lib/i18n/zh-CN`), keeping public route bundles strictly limited
 * to `common` + `landing` (~20KB vs ~230KB).
 */
export function registerFullZhCN(dict: Translations): void {
  registeredFullZhCN = dict;
  testFallbackContext = {
    locale: DEFAULT_LOCALE,
    t: dict,
    setLocale: () => {},
  };
}

export function getRegisteredFullZhCN(): Translations | null {
  return registeredFullZhCN;
}

export const I18nContext = createContext<I18nContextValue>(DEFAULT_I18N_CONTEXT);

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (ctx === DEFAULT_I18N_CONTEXT && testFallbackContext !== null) {
    return testFallbackContext;
  }
  return ctx;
}

/** Template string interpolation: fmt("Found {count} results", { count: 5 }) */
export function fmt(template: string, vars: Record<string, string | number>): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replace(`{${key}}`, String(value));
  }
  return result;
}
