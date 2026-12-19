import zhCN, { type Translations } from "./zh-CN";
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

const translationCache = new Map<Locale, Translations>([[DEFAULT_LOCALE, zhCN]]);
const inFlightLoads = new Map<Locale, Promise<Translations>>();

/** Returns cached translations if the locale has already been loaded (default zh-CN is always present). */
export function getLoadedTranslations(locale: Locale): Translations | undefined {
  return translationCache.get(locale);
}

/** Synchronous lookup that falls back to zh-CN while a lazy locale chunk is still in flight. */
export function getSyncTranslations(locale: Locale): Translations {
  return translationCache.get(locale) ?? zhCN;
}

/**
 * Loads and caches translations for the requested locale.
 * Default zh-CN resolves synchronously from cache; non-default en-US loads dynamically via import("./en-US").
 */
export function loadTranslations(locale: Locale): Promise<Translations> {
  const cached = translationCache.get(locale);
  if (cached) return Promise.resolve(cached);

  const pending = inFlightLoads.get(locale);
  if (pending) return pending;

  const loaderPromise = import("./en-US")
    .then((mod) => {
      const dict = mod.default;
      translationCache.set(locale, dict);
      inFlightLoads.delete(locale);
      return dict;
    })
    .catch((err) => {
      inFlightLoads.delete(locale);
      throw err;
    });

  inFlightLoads.set(locale, loaderPromise);
  return loaderPromise;
}

/** Clears dynamically loaded locale caches (keeps synchronous default zh-CN) for unit tests. */
export function resetLocaleCacheForTests(): void {
  for (const key of [...translationCache.keys()]) {
    if (key !== DEFAULT_LOCALE) translationCache.delete(key);
  }
  inFlightLoads.clear();
}
