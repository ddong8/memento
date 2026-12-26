export type { Locale, DeepStringify } from "./types";
export type { Translations } from "./zh-CN";
export {
  DEFAULT_LOCALE,
  LOCALE_META,
  SUPPORTED_LOCALES,
  isLocale,
  I18nContext,
  useI18n,
  fmt,
  createSafeTranslationsProxy,
  registerFullZhCN,
  type I18nContextValue,
} from "./context";
export { PublicI18nProvider, type PublicI18nProviderProps } from "./public-provider";
export {
  getLoadedTranslations,
  getSyncTranslations,
  loadTranslations,
  resetLocaleCacheForTests,
  namespacesForPathname,
  loadI18nNamespace,
  getLoadedNamespaceSlice,
  getNamespaceCacheVersion,
  subscribeNamespaceCacheVersion,
  namespaceForSectionKey,
  preloadI18nNamespacesForPath,
  requestI18nNamespace,
  type LazyI18nNamespace,
} from "./loader";
export {
  I18nProvider,
  type I18nProviderProps,
} from "./provider";
