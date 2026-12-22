import type { Translations } from "./zh-CN";
import type { Locale } from "./types";
import {
  DEFAULT_LOCALE,
  LOCALE_META,
  SUPPORTED_LOCALES,
  defaultPublicTranslations,
  getRegisteredFullZhCN,
  isLocale,
} from "./context";

export { DEFAULT_LOCALE, LOCALE_META, SUPPORTED_LOCALES, isLocale };

const translationCache = new Map<Locale, Translations>();
const inFlightLoads = new Map<Locale, Promise<Translations>>();

function getCachedZhCN(): Translations | undefined {
  const existing = translationCache.get(DEFAULT_LOCALE);
  if (existing) return existing;
  const registered = getRegisteredFullZhCN();
  if (registered) {
    translationCache.set(DEFAULT_LOCALE, registered);
    return registered;
  }
  return undefined;
}

/** Returns cached translations if the locale has already been loaded. */
export function getLoadedTranslations(locale: Locale): Translations | undefined {
  if (locale === DEFAULT_LOCALE) return getCachedZhCN();
  return translationCache.get(locale);
}

/** Synchronous lookup that falls back to loaded zh-CN (or safe public proxy) while a lazy chunk is in flight. */
export function getSyncTranslations(locale: Locale): Translations {
  return getLoadedTranslations(locale) ?? getCachedZhCN() ?? defaultPublicTranslations;
}

/**
 * Loads and caches full translations for the requested locale on demand.
 * Both full zh-CN (when not yet registered by AuthenticatedAppShell) and en-US are dynamically imported
 * so public routes (`/`, `/auth/*`, `/privacy`, `/support`) never bundle heavy authenticated slices.
 */
export function loadTranslations(locale: Locale): Promise<Translations> {
  const cached = getLoadedTranslations(locale);
  if (cached) return Promise.resolve(cached);

  const pending = inFlightLoads.get(locale);
  if (pending) return pending;

  const loaderPromise = (locale === "en-US" ? import("./en-US") : import("./zh-CN"))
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

/** Clears dynamically loaded locale caches (keeps registered default zh-CN) for unit tests. */
export function resetLocaleCacheForTests(): void {
  for (const key of [...translationCache.keys()]) {
    if (key !== DEFAULT_LOCALE) translationCache.delete(key);
  }
  inFlightLoads.clear();
}
