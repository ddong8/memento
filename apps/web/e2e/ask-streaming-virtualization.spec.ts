import { expect, test } from "@playwright/test";

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";

test.describe("Ask streaming & bidirectional virtual scrolling", () => {
  test.beforeEach(async ({ request, page }) => {
    await request.post("/api/__e2e/state");
    await page.addInitScript(
      ({ token, refresh }) => {
        localStorage.setItem("dr_token", token);
        localStorage.setItem("dr_refresh_token", refresh);
      },
      { token: MAIN_JWT, refresh: REFRESH_JWT },
    );
  });

  test("streams thinking, tool_call and answer deltas in real Chromium", async ({ page, request }) => {
    await page.goto("/ask");
    const composer = page.locator("textarea").first();
    await expect(composer).toBeVisible({ timeout: 15_000 });

    await composer.fill("Playwright 实时流式验证问题");
    await composer.press("Enter");

    await expect(page.getByText("已完成 E2E 流式回复", { exact: false })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Playwright 实时流式验证问题", { exact: false }).first()).toBeVisible();

    // Ensure no long-lived main JWT ever leaked into query params during the session
    const state = await (await request.get("/api/__e2e/state")).json();
    expect(state.observedQueryMainJwt).toEqual([]);
  });

  test("renders 120-turn conversation with bounded virtualized DOM window and bidirectional scroll", async ({ page }) => {
    await page.goto("/ask?id=conv-e2e-long-120");

    // Wait for conversation turns to render
    await expect(page.getByText("长对话虚拟化测试", { exact: false }).first()).toBeVisible({ timeout: 15_000 });

    // Count rendered turn nodes — virtualization must keep mounted DOM bounded well below 120 turns
    const metrics = await page.evaluate(() => {
      const turnNodes = document.querySelectorAll('[data-turn-index], [data-message-role]');
      const textMatches = (document.body.innerText.match(/长对话虚拟化测试回复 #\d+/g) || []).length;
      return {
        turnNodesCount: turnNodes.length,
        renderedReplies: textMatches,
      };
    });
    expect(metrics.renderedReplies).toBeGreaterThan(0);
    expect(metrics.renderedReplies).toBeLessThan(60);

    // Scroll upwards to top of the scrollable container and verify early turns mount cleanly
    const scrolledTop = await page.evaluate(() => {
      const scrollers = Array.from(document.querySelectorAll("div, main")).filter((el) => {
        const st = getComputedStyle(el);
        return (st.overflowY === "auto" || st.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 200;
      });
      const target = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
      if (!target) return false;
      target.scrollTop = 0;
      target.dispatchEvent(new Event("scroll"));
      return true;
    });
    expect(scrolledTop).toBe(true);

    await expect(page.getByText("长对话虚拟化测试提问 #1", { exact: false }).first()).toBeVisible({ timeout: 10_000 });
  });
});
