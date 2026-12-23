// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nContext } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import { computeTokenCacheHitPct, formatTokenCompact, formatTokenReadable } from "../src/lib/token-format";

const getDailyDatesMock = vi.fn();

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));

vi.mock("@/lib/api-client", () => ({
  api: {
    getDailyDates: (...args: unknown[]) => getDailyDatesMock(...args),
  },
}));

vi.mock("@/lib/ask/cache-reset", () => ({
  registerAskCacheCleanup: vi.fn(),
}));

import DailyPage, {
  clearDailyClientCache,
  computeNeededHistoryDays,
  DAILY_MAX_HISTORY_DAYS,
} from "../src/app/daily/DailyClient";

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("DailyClient history window expansion & daily token co-display", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    clearDailyClientCache();
    getDailyDatesMock.mockReset();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
  });

  it("formats compact & readable token counts and cache hit percentages accurately", () => {
    expect(formatTokenCompact(0)).toBe("0");
    expect(formatTokenCompact(850)).toBe("850");
    expect(formatTokenCompact(45_200)).toBe("45.2K");
    expect(formatTokenCompact(18_400_000)).toBe("18.4M");
    expect(formatTokenCompact(10_740_000_000)).toBe("10.7B");

    expect(formatTokenReadable(40_718_741_434, "zh-CN")).toBe("407.2 亿");
    expect(formatTokenReadable(125_000, "zh-CN")).toBe("12.5 万");
    expect(formatTokenReadable(1_500_000_000, "en-US")).toBe("1.50B");

    expect(computeTokenCacheHitPct(100, 900, 0)).toBe(90);
    expect(computeTokenCacheHitPct(0, 0, 0)).toBeNull();
  });

  it("removes the 365-day hard cap and expands history window across multiple years", () => {
    const nowMs = Date.UTC(2026, 11, 23);
    const twoYearsAgo = new Date(Date.UTC(2024, 9, 1));
    const expanded = computeNeededHistoryDays(twoYearsAgo, 365, nowMs);
    expect(expanded).toBeGreaterThan(800);
    expect(expanded).toBeLessThanOrEqual(DAILY_MAX_HISTORY_DAYS);

    const fifteenYearsAgo = new Date(Date.UTC(2011, 0, 1));
    expect(computeNeededHistoryDays(fifteenYearsAgo, 365, nowMs)).toBe(DAILY_MAX_HISTORY_DAYS);
  });

  it("renders daily messages & tokens together on the calendar and loads >365 days when navigating to previous year", async () => {
    const now = new Date();
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

    getDailyDatesMock.mockResolvedValue([
      {
        date: todayIso,
        document_count: 58,
        message_count: 58,
        tools: ["antigravity", "claude_code"],
        tokens_total: 125_000_000,
        tokens_input: 5_000_000,
        tokens_cache_read: 115_000_000,
        tokens_cache_write: 2_000_000,
        tokens_output: 3_000_000,
        token_calls: 142,
      },
    ]);

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <I18nContext.Provider value={{ locale: "zh-CN", setLocale: vi.fn(), t: locales["zh-CN"].translations }}>
          <DailyPage />
        </I18nContext.Provider>,
      );
    });
    await flushMicrotasks();

    expect(getDailyDatesMock).toHaveBeenCalledWith(365);

    const text = host.textContent || "";
    expect(text).toContain("本月 Token 消耗");
    expect(text).toContain("1.25 亿");
    expect(text).toContain("125M");
    expect(text).toContain("142 次调用");

    // Switching metric tab to Token works
    const tokenTab = Array.from(host.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === "Token",
    ) as HTMLButtonElement | undefined;
    expect(tokenTab).toBeTruthy();
    await act(async () => {
      tokenTab!.click();
    });
    expect(tokenTab!.getAttribute("aria-selected")).toBe("true");

    // Clicking Prev Year expands lookback past 365 days
    const prevYearBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "去年",
    ) as HTMLButtonElement | undefined;
    expect(prevYearBtn).toBeTruthy();
    await act(async () => {
      prevYearBtn!.click();
    });
    await flushMicrotasks();

    const calledDays = getDailyDatesMock.mock.calls.map((args) => Number(args[0]));
    expect(Math.max(...calledDays)).toBeGreaterThan(365);
  });
});
