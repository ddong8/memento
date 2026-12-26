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

export type LazyI18nNamespace = "admin" | "studio" | "memory" | "tasks-plans";

const translationCache = new Map<Locale, Translations>();
const inFlightLoads = new Map<Locale, Promise<Translations>>();
const namespaceSliceCache = new Map<string, Record<string, unknown>>();
const inFlightNamespaceLoads = new Map<string, Promise<Record<string, unknown>>>();
const namespaceRequestListeners = new Set<(ns: LazyI18nNamespace) => void>();
let namespaceCacheVersion = 0;
const namespaceCacheListeners = new Set<() => void>();

function notifyNamespaceCacheChanged(): void {
  namespaceCacheVersion += 1;
  for (const listener of namespaceCacheListeners) {
    listener();
  }
}

export function getNamespaceCacheVersion(): number {
  return namespaceCacheVersion;
}

export function subscribeNamespaceCacheVersion(listener: () => void): () => void {
  namespaceCacheListeners.add(listener);
  return () => {
    namespaceCacheListeners.delete(listener);
  };
}

/** Reverse map from top-level lazy i18n section key to its lazy chunk namespace. */
export const LAZY_SECTION_TO_NAMESPACE: Readonly<Record<string, LazyI18nNamespace>> = {
  admin: "admin",
  health: "admin",
  share: "studio",
  studio: "studio",
  persona: "memory",
  memoryShare: "memory",
  dreaming: "memory",
  skills: "memory",
  tasks: "tasks-plans",
  plans: "tasks-plans",
  todos: "tasks-plans",
  taskRun: "tasks-plans",
};

export function namespaceForSectionKey(sectionKey: string): LazyI18nNamespace | null {
  return Object.prototype.hasOwnProperty.call(LAZY_SECTION_TO_NAMESPACE, sectionKey)
    ? LAZY_SECTION_TO_NAMESPACE[sectionKey]
    : null;
}

function nsCacheKey(locale: Locale, ns: LazyI18nNamespace): string {
  return `${locale}:${ns}`;
}

/** Route-to-namespace map for lazy-loaded heavy i18n slices (`admin`, `studio`, `memory`, `tasks-plans`). */
export function namespacesForPathname(pathname: string | null | undefined): LazyI18nNamespace[] {
  if (!pathname) return [];
  const p = pathname.split(/[?#]/)[0] || pathname;
  const needed: LazyI18nNamespace[] = [];
  if (p === "/admin" || p.startsWith("/admin/") || p === "/status" || p.startsWith("/status/")) {
    needed.push("admin");
  }
  if (
    p === "/studio" ||
    p.startsWith("/studio/") ||
    p === "/s" ||
    p.startsWith("/s/") ||
    p === "/conversations" ||
    p.startsWith("/conversations/") ||
    p === "/daily" ||
    p.startsWith("/daily/") ||
    p === "/projects" ||
    p.startsWith("/projects/")
  ) {
    needed.push("studio");
  }
  if (p === "/memory" || p.startsWith("/memory/") || p === "/skills" || p.startsWith("/skills/")) {
    needed.push("memory");
  }
  if (
    p === "/ask" ||
    p.startsWith("/ask/") ||
    p === "/inbox" ||
    p.startsWith("/inbox/") ||
    p === "/tasks" ||
    p.startsWith("/tasks/") ||
    p === "/plans" ||
    p.startsWith("/plans/")
  ) {
    needed.push("tasks-plans");
  }
  return needed;
}

export function getLoadedNamespaceSlice(
  locale: Locale,
  ns: LazyI18nNamespace,
): Record<string, unknown> | undefined {
  return namespaceSliceCache.get(nsCacheKey(locale, ns));
}

export function getAllLoadedNamespaceSlices(locale: Locale): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const ns of ["admin", "studio", "memory", "tasks-plans"] as const) {
    const slice = namespaceSliceCache.get(nsCacheKey(locale, ns));
    if (slice) Object.assign(merged, slice);
  }
  return merged;
}

function importNamespaceSlice(locale: Locale, ns: LazyI18nNamespace): Promise<{ default: Record<string, unknown> }> {
  if (locale === "en-US") {
    switch (ns) {
      case "admin":
        return import("./en-US/admin") as Promise<{ default: Record<string, unknown> }>;
      case "studio":
        return import("./en-US/studio") as Promise<{ default: Record<string, unknown> }>;
      case "memory":
        return import("./en-US/memory") as Promise<{ default: Record<string, unknown> }>;
      case "tasks-plans":
        return import("./en-US/tasks-plans") as Promise<{ default: Record<string, unknown> }>;
    }
  }
  switch (ns) {
    case "admin":
      return import("./zh-CN/admin") as Promise<{ default: Record<string, unknown> }>;
    case "studio":
      return import("./zh-CN/studio") as Promise<{ default: Record<string, unknown> }>;
    case "memory":
      return import("./zh-CN/memory") as Promise<{ default: Record<string, unknown> }>;
    case "tasks-plans":
      return import("./zh-CN/tasks-plans") as Promise<{ default: Record<string, unknown> }>;
  }
}

export function loadI18nNamespace(
  locale: Locale,
  ns: LazyI18nNamespace,
): Promise<Record<string, unknown>> {
  const key = nsCacheKey(locale, ns);
  const cached = namespaceSliceCache.get(key);
  if (cached) return Promise.resolve(cached);

  const pending = inFlightNamespaceLoads.get(key);
  if (pending) return pending;

  const p = importNamespaceSlice(locale, ns)
    .then((mod) => {
      const slice = mod.default;
      namespaceSliceCache.set(key, slice);
      inFlightNamespaceLoads.delete(key);
      notifyNamespaceCacheChanged();
      return slice;
    })
    .catch((err) => {
      inFlightNamespaceLoads.delete(key);
      throw err;
    });
  inFlightNamespaceLoads.set(key, p);
  return p;
}

export function preloadI18nNamespacesForPath(locale: Locale, pathname: string | null | undefined): void {
  for (const ns of namespacesForPathname(pathname)) {
    if (!getLoadedNamespaceSlice(locale, ns)) {
      void loadI18nNamespace(locale, ns).catch(() => {});
    }
  }
}

/** Signal the active I18nProvider to load an extra lazy namespace (e.g. ShareModal opening on /ask). */
export function requestI18nNamespace(ns: LazyI18nNamespace): void {
  for (const cb of namespaceRequestListeners) {
    cb(ns);
  }
}

export function subscribeI18nNamespaceRequest(cb: (ns: LazyI18nNamespace) => void): () => void {
  namespaceRequestListeners.add(cb);
  return () => {
    namespaceRequestListeners.delete(cb);
  };
}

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
  namespaceSliceCache.clear();
  inFlightNamespaceLoads.clear();
  notifyNamespaceCacheChanged();
}
