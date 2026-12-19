import { expect, test } from "@playwright/test";

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";

const MOBILE_VIEWPORTS = [
  { name: "320px", width: 320, height: 667 },
  { name: "390px", width: 390, height: 844 },
];

test.use({ locale: "zh-CN" });

test.describe("Collaborative plans list, detail view & mobile layout", () => {
  test.beforeEach(async ({ request, page }) => {
    await request.post("/api/__e2e/state");
    await page.addInitScript(
      ({ token, refresh }) => {
        localStorage.setItem("dr_locale", "zh-CN");
        localStorage.setItem("dr_token", token);
        localStorage.setItem("dr_refresh_token", refresh);
      },
      { token: MAIN_JWT, refresh: REFRESH_JWT },
    );
  });

  test("renders plan list on /plans and navigates to /plans/<id> with roster, steps & assigned devices/agents/models", async ({
    page,
    request,
  }) => {
    await page.goto("/plans");

    // Plan list shows both collaborative plans with progress and status badges
    const runningCard = page.getByRole("link", { name: /跨设备并发改造：媒体票据续签与 E2E 验收/ });
    await expect(runningCard).toBeVisible({ timeout: 15_000 });
    await expect(runningCard).toContainText("执行中");
    await expect(runningCard).toContainText("1/3 个子任务");

    const doneCard = page.getByRole("link", { name: /长期记忆检索与知识图谱索引优化/ });
    await expect(doneCard).toBeVisible();
    await expect(doneCard).toContainText("已完成");

    // Navigate into plan detail
    await runningCard.click();
    await page.waitForURL(/\/plans\/plan-e2e-collab-1/, { timeout: 15_000 });

    // Verify header, goal, note and assigned roster (device + agent + model)
    await expect(page.getByText("跨设备并发改造：媒体票据续签与 E2E 验收").first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("本次安排")).toBeVisible();
    await expect(page.getByText("Mac-Studio-M3 · Claude Code")).toBeVisible();
    await expect(page.getByText("claude-opus-4-6 · 2 个子任务")).toBeVisible();
    await expect(page.getByText("Linux-Worker-01 · Antigravity")).toBeVisible();
    await expect(page.getByText("gemini-3-pro · 1 个子任务")).toBeVisible();

    // Verify excluded spent models disclosure
    await expect(page.getByText("没有安排的模型：")).toBeVisible();
    await expect(page.getByText(/Codex gpt-5\.3-codex.*5小时窗口额度用完.*Linux-Worker-01/)).toBeVisible();

    // Verify staged execution waves & step cards
    await expect(page.getByText("第 1 批")).toBeVisible();
    await expect(page.getByText("2 个子任务并行")).toBeVisible();
    await expect(page.getByText("第 2 批")).toBeVisible();
    await expect(page.getByText("服务端媒体票据签发接口加固")).toBeVisible();
    await expect(page.getByText("Web 端下载链接票据自动续签")).toBeVisible();
    await expect(page.getByText("全仓回归与交付复核")).toBeVisible();
    await expect(page.getByText("改动已合回源目录（3 个文件）")).toBeVisible();

    // Expand step 1 result markdown and collapse cleanly
    await page.getByRole("button", { name: "看结果" }).first().click();
    await expect(page.getByText("已完成服务端 media_ticket 签发、吊销与受限 scope 校验")).toBeVisible();
    await page.getByRole("button", { name: "收起" }).first().click();

    const state = await (await request.get("/api/__e2e/state")).json();
    expect(state.observedQueryMainJwt).toEqual([]);
  });

  for (const vp of MOBILE_VIEWPORTS) {
    test(`has zero horizontal overflow on /plans and /plans/<id> at ${vp.name}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });

      for (const route of ["/plans", "/plans/plan-e2e-collab-1"]) {
        await page.goto(route, { waitUntil: "domcontentloaded" });
        await expect(page.getByText("跨设备并发改造：媒体票据续签与 E2E 验收").first()).toBeVisible({
          timeout: 15_000,
        });
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        expect(
          overflow.scrollWidth,
          `Route ${route} overflowed at ${vp.name}: scrollWidth=${overflow.scrollWidth}, innerWidth=${overflow.innerWidth}`,
        ).toBeLessThanOrEqual(overflow.innerWidth + 1);
      }
    });
  }
});
