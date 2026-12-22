// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import zhCN from "../src/lib/i18n/zh-CN";
import enUS from "../src/lib/i18n/en-US";
import { locales, zhCN as exportedZhCN, enUS as exportedEnUS } from "../src/lib/i18n/locales-sync";
import {
  DEFAULT_LOCALE,
  I18nProvider,
  LOCALE_META,
  fmt,
  getLoadedTranslations,
  getSyncTranslations,
  loadTranslations,
  resetLocaleCacheForTests,
  useI18n,
} from "../src/lib/i18n";

import zhCommon from "../src/lib/i18n/zh-CN/common";
import enCommon from "../src/lib/i18n/en-US/common";
import zhAsk from "../src/lib/i18n/zh-CN/ask";
import enAsk from "../src/lib/i18n/en-US/ask";
import zhStudio from "../src/lib/i18n/zh-CN/studio";
import enStudio from "../src/lib/i18n/en-US/studio";
import zhMemory from "../src/lib/i18n/zh-CN/memory";
import enMemory from "../src/lib/i18n/en-US/memory";
import zhAdmin from "../src/lib/i18n/zh-CN/admin";
import enAdmin from "../src/lib/i18n/en-US/admin";
import zhTasksPlans from "../src/lib/i18n/zh-CN/tasks-plans";
import enTasksPlans from "../src/lib/i18n/en-US/tasks-plans";
import zhDevicesProjects from "../src/lib/i18n/zh-CN/devices-projects";
import enDevicesProjects from "../src/lib/i18n/en-US/devices-projects";
import zhLanding from "../src/lib/i18n/zh-CN/landing";
import enLanding from "../src/lib/i18n/en-US/landing";

function collectLeafPaths(obj: unknown, prefix = ""): string[] {
  const out: string[] = [];
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") {
        out.push(next);
      } else {
        out.push(...collectLeafPaths(v, next));
      }
    }
  }
  return out.sort();
}

const SLICE_PAIRS = [
  ["common", zhCommon, enCommon],
  ["ask", zhAsk, enAsk],
  ["studio", zhStudio, enStudio],
  ["memory", zhMemory, enMemory],
  ["admin", zhAdmin, enAdmin],
  ["tasks-plans", zhTasksPlans, enTasksPlans],
  ["devices-projects", zhDevicesProjects, enDevicesProjects],
  ["landing", zhLanding, enLanding],
] as const;

describe("i18n modular domain slices & lazy locale loading", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetLocaleCacheForTests();
  });

  afterEach(() => {
    resetLocaleCacheForTests();
    document.body.innerHTML = "";
  });

  it("mirrors zh-CN and en-US slice files on disk and keeps every slice key path 100% identical", () => {
    const zhDir = join(__dirname, "../src/lib/i18n/zh-CN");
    const enDir = join(__dirname, "../src/lib/i18n/en-US");
    const zhFiles = readdirSync(zhDir).filter((f) => f.endsWith(".ts")).sort();
    const enFiles = readdirSync(enDir).filter((f) => f.endsWith(".ts")).sort();

    expect(zhFiles).toEqual(enFiles);
    expect(zhFiles).toEqual(SLICE_PAIRS.map(([name]) => `${name}.ts`).sort());

    const seenTopKeys = new Set<string>();
    for (const [sliceName, zhSlice, enSlice] of SLICE_PAIRS) {
      const zhPaths = collectLeafPaths(zhSlice);
      const enPaths = collectLeafPaths(enSlice);
      expect(enPaths, `Slice "${sliceName}" leaf paths differ`).toEqual(zhPaths);
      expect(zhPaths.length, `Slice "${sliceName}" should not be empty`).toBeGreaterThan(0);

      // Ensure no top-level key collides across slices
      for (const topKey of Object.keys(zhSlice)) {
        expect(seenTopKeys.has(topKey), `Duplicate top-level i18n key: ${topKey}`).toBe(false);
        seenTopKeys.add(topKey);
      }
    }

    // Aggregated dictionaries must match exact union of all slices
    expect(collectLeafPaths(zhCN)).toEqual(collectLeafPaths(enUS));
    expect(Object.keys(zhCN).sort()).toEqual([...seenTopKeys].sort());
  });

  it("preserves synchronous compatibility exports (zhCN, enUS, locales, fmt, LOCALE_META)", () => {
    expect(DEFAULT_LOCALE).toBe("zh-CN");
    expect(exportedZhCN).toBe(zhCN);
    expect(exportedEnUS).toBe(enUS);
    expect(locales["zh-CN"].translations).toBe(zhCN);
    expect(locales["en-US"].translations).toBe(enUS);
    expect(LOCALE_META["zh-CN"].label).toBe("中文");
    expect(LOCALE_META["en-US"].label).toBe("English");
    expect(fmt("Found {count} items in {name}", { count: 3, name: "memento" })).toBe(
      "Found 3 items in memento",
    );
  });

  it("keeps default zh-CN synchronous and lazily loads & caches en-US on demand", async () => {
    expect(getLoadedTranslations("zh-CN")).toBe(zhCN);
    expect(getLoadedTranslations("en-US")).toBeUndefined();
    expect(getSyncTranslations("en-US")).toBe(zhCN);

    const [first, second] = await Promise.all([
      loadTranslations("en-US"),
      loadTranslations("en-US"),
    ]);
    expect(first).toBe(second);
    expect(first.nav.ask).toBe(enUS.nav.ask);
    expect(getLoadedTranslations("en-US")).toBe(first);
    expect(getSyncTranslations("en-US")).toBe(first);

    // Guard: runtime barrel/loader/provider and ClientLayout must never statically import en-US or locales-sync
    const indexSrc = readFileSync(join(__dirname, "../src/lib/i18n/index.ts"), "utf8");
    const loaderSrc = readFileSync(join(__dirname, "../src/lib/i18n/loader.ts"), "utf8");
    const providerSrc = readFileSync(join(__dirname, "../src/lib/i18n/provider.tsx"), "utf8");
    const layoutSrc = readFileSync(join(__dirname, "../src/app/client-layout.tsx"), "utf8");
    expect(loaderSrc).toContain('import("./en-US")');
    expect(indexSrc).not.toMatch(/locales-sync|en-US/);
    expect(indexSrc).not.toMatch(/^(?:import|export)\s+(?!type\b).*["']\.\/zh-CN["']/m);
    expect(loaderSrc).not.toMatch(/^import\s+(?!type\b).*["']\.\/(?:en-US|zh-CN)["']/m);
    expect(providerSrc).not.toMatch(/^import\s+(?!type\b).*["']\.\/(?:en-US|zh-CN)["']/m);
    expect(layoutSrc).not.toMatch(/locales\b/);
  });

  it("switches I18nProvider from synchronous zh-CN to lazily loaded en-US cleanly", async () => {
    function Probe() {
      const { locale, t, setLocale } = useI18n();
      return React.createElement(
        "div",
        null,
        React.createElement("span", { "data-testid": "locale" }, locale),
        React.createElement("span", { "data-testid": "nav-ask" }, t.nav.ask),
        React.createElement("span", { "data-testid": "studio-render" }, t.studio.renderMaster),
        React.createElement(
          "button",
          { type: "button", "data-testid": "to-en", onClick: () => setLocale("en-US") },
          "EN",
        ),
        React.createElement(
          "button",
          { type: "button", "data-testid": "to-zh", onClick: () => setLocale("zh-CN") },
          "ZH",
        ),
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(I18nProvider, null, React.createElement(Probe)));
    });

    // Synchronous zh-CN on first paint
    expect(host.querySelector('[data-testid="locale"]')?.textContent).toBe("zh-CN");
    expect(host.querySelector('[data-testid="nav-ask"]')?.textContent).toBe(zhCN.nav.ask);
    expect(host.querySelector('[data-testid="studio-render"]')?.textContent).toBe(zhCN.studio.renderMaster);

    // Switch to en-US -> dynamically imports en-US and updates rendered copy
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="to-en"]')?.click();
    });
    // Flush dynamic import promise microtasks
    await act(async () => {
      await loadTranslations("en-US");
    });

    expect(host.querySelector('[data-testid="locale"]')?.textContent).toBe("en-US");
    expect(host.querySelector('[data-testid="nav-ask"]')?.textContent).toBe(enUS.nav.ask);
    expect(host.querySelector('[data-testid="studio-render"]')?.textContent).toBe(enUS.studio.renderMaster);

    // Switch back to zh-CN synchronously
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="to-zh"]')?.click();
    });
    expect(host.querySelector('[data-testid="locale"]')?.textContent).toBe("zh-CN");
    expect(host.querySelector('[data-testid="nav-ask"]')?.textContent).toBe(zhCN.nav.ask);

    await act(async () => {
      root.unmount();
    });
  });
});
