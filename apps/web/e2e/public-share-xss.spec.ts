import { expect, test } from "@playwright/test";

test.describe("Public share page SSR & XSS sanitization", () => {
  test("renders shared markdown safely and blocks script, iframe, svg onload, img onerror and javascript: URLs", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/s/xss-demo");

    // Legitimate content renders cleanly
    await expect(page.getByText("安全渲染验收报告")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("rendered-ok")).toBeVisible();

    // Verify ZERO XSS payload executed or survived into the live DOM
    const audit = await page.evaluate(() => {
      const triggered = (window as unknown as Record<string, unknown>).__xssTriggered ?? null;
      const main = document.querySelector("main") || document.body;
      const iframes = main.querySelectorAll("iframe").length;
      const inlineScripts = Array.from(main.querySelectorAll("script")).filter((s) =>
        (s.textContent || "").includes("__xssTriggered"),
      ).length;
      const eventHandlers = main.querySelectorAll("[onerror], [onload], [onclick]").length;
      const jsLinks = Array.from(main.querySelectorAll("a[href]")).filter((a) =>
        /^javascript:/i.test((a.getAttribute("href") || "").trim()),
      ).length;
      return { triggered, iframes, inlineScripts, eventHandlers, jsLinks };
    });

    expect(audit.triggered).toBeNull();
    expect(audit.iframes).toBe(0);
    expect(audit.inlineScripts).toBe(0);
    expect(audit.eventHandlers).toBe(0);
    expect(audit.jsLinks).toBe(0);
    expect(pageErrors).toEqual([]);
  });
});
