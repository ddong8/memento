import zhCN, { type Translations } from "./zh-CN";
import enUS from "./en-US";
import { LOCALE_META } from "./loader";
import type { Locale } from "./types";

export { zhCN, enUS };

/**
 * Synchronous locale map preserved for backward compatibility with existing unit tests and SSR callers.
 * Runtime UI components should prefer `I18nProvider` / `LOCALE_META` / `loadTranslations` so non-default
 * locale dictionaries stay out of the initial client bundle.
 */
export const locales: Record<Locale, { label: string; translations: Translations }> = {
  "zh-CN": { label: LOCALE_META["zh-CN"].label, translations: zhCN },
  "en-US": { label: LOCALE_META["en-US"].label, translations: enUS },
};
