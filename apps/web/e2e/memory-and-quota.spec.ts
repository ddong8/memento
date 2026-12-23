import { expect, test } from "@playwright/test";

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";

test.use({ locale: "zh-CN" });

test.describe("Long-term memory categories/search & live agent quota panel", () => {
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

  test("renders categorized long-term memory tree, filters by dimension, and runs cognitive search on /memory", async ({
    page,
    request,
  }) => {
    await page.goto("/memory");

    // Expand right cockpit panel from default 3D fullscreen stage
    const expandBtn = page.getByRole("button", { name: "展开右侧知识准则中枢" });
    await expect(expandBtn).toBeVisible({ timeout: 15_000 });
    await expandBtn.click();

    // Verify all categories and memory entries render in the core memory tree
    await expect(page.getByText("禁止主 JWT 进入 URL 查询参数")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Memento 全 TypeScript Monorepo")).toBeVisible();
    await expect(page.getByText("全功能移动端零横向溢出适配")).toBeVisible();

    // Filter by category dimension ("工程铁律" -> category=rules)
    await page.getByRole("button", { name: "工程铁律" }).click();
    await expect(page.getByText("禁止主 JWT 进入 URL 查询参数")).toBeVisible();
    await expect(page.getByText("Memento 全 TypeScript Monorepo")).toHaveCount(0);

    // Reset back to all dimensions
    await page.getByRole("button", { name: "全部维度" }).click();
    await expect(page.getByText("Memento 全 TypeScript Monorepo")).toBeVisible({ timeout: 10_000 });

    // Filter tree locally via branch filter input
    const branchFilter = page.getByPlaceholder("过滤准则分支...");
    await branchFilter.fill("移动端");
    await expect(page.getByText("全功能移动端零横向溢出适配")).toBeVisible();
    await expect(page.getByText("禁止主 JWT 进入 URL 查询参数")).toHaveCount(0);
    await page.getByRole("button", { name: "清除搜索" }).click();

    // Switch to cognitive search tab and query both knowledge graph & semantic passages
    await page.getByRole("button", { name: "认知检索" }).click();
    const searchInput = page.getByRole("searchbox", { name: "检索记忆与会话" });
    await expect(searchInput).toBeVisible();
    await searchInput.fill("票据");
    await page.getByRole("button", { name: "检索", exact: true }).click();

    await expect(page.getByRole("button", { name: "MediaTicket" })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("媒体票据续签与工作台安全设计")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/关键词与语义.*已重排/)).toBeVisible();

    const state = await (await request.get("/api/__e2e/state")).json();
    expect(state.observedQueryMainJwt).toEqual([]);
  });

  test("opens real-time agent quota panel on /ask and accurately reflects online device & healthy agent states", async ({
    page,
    request,
  }) => {
    await page.goto("/ask");

    // Wait for /ask top bar quota trigger to hydrate with live online status
    const quotaTrigger = page
      .locator(
        'header button[aria-label*="AI 额度"], header button[aria-label*="模型"], header button[aria-label*="Quotas" i]',
      )
      .first();
    await expect(quotaTrigger).toBeVisible({ timeout: 15_000 });

    // Top bar chip must not falsely report offline / unreported / stopped
    await expect(quotaTrigger).not.toContainText("离线");
    await expect(quotaTrigger).not.toContainText("未上报");
    await expect(quotaTrigger).not.toContainText("未启动");

    // Open real-time quota dialog
    await quotaTrigger.click();
    const dialog = page.getByRole("dialog", { name: "智能体实时额度面板" });
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // Online device name and all 4 agents must render accurately with healthy status
    await expect(dialog).toContainText("探测设备: Mac-Studio-M3");
    await expect(dialog).toContainText("Google Antigravity");
    await expect(dialog).toContainText("Google AI Pro");
    await expect(dialog).toContainText("82% 剩余");
    await expect(dialog).toContainText("Claude Code");
    await expect(dialog).toContainText("Claude Max");
    await expect(dialog).toContainText("76% 剩余");
    await expect(dialog).toContainText("OpenAI Codex");
    await expect(dialog).toContainText("ChatGPT Plus");
    await expect(dialog).toContainText("WorkBuddy");
    await expect(dialog).toContainText("ACP 网关在线");

    // Must never falsely show offline, stale, or unavailable error banners when device & agents are online
    await expect(dialog.locator('[data-testid="quota-stale-banner"]')).toHaveCount(0);
    await expect(dialog).not.toContainText("设备已离线");
    await expect(dialog).not.toContainText("数据已过期");
    await expect(dialog).not.toContainText("离线缓存");
    await expect(dialog).not.toContainText("未启动");
    await expect(dialog).not.toContainText("未检测到");
    await expect(dialog).not.toContainText("未配置");
    await expect(dialog).not.toContainText("未运行");

    // Trigger manual live refresh and verify server probe ran cleanly
    await dialog.getByRole("button", { name: "刷新配额" }).click();
    await expect
      .poll(async () => {
        const st = await (await request.get("/api/__e2e/state")).json();
        return st.quotaRefreshCount as number;
      })
      .toBeGreaterThanOrEqual(1);
    await expect(dialog.locator('[data-testid="quota-stale-banner"]')).toHaveCount(0);

    // Close modal cleanly via Escape
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // Verify mobile viewport (390px) ALSO renders the live AI quota badge directly in the top bar and opens the panel
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileQuotaTrigger = page
      .locator(
        'header button[aria-label*="AI 额度"], header button[aria-label*="模型"], header button[aria-label*="Quotas" i]',
      )
      .first();
    await expect(mobileQuotaTrigger).toBeVisible({ timeout: 10_000 });
    await expect(mobileQuotaTrigger).toContainText(/%/);
    await mobileQuotaTrigger.click();
    await expect(page.getByRole("dialog", { name: "智能体实时额度面板" })).toBeVisible({ timeout: 10_000 });

    const state = await (await request.get("/api/__e2e/state")).json();
    expect(state.observedQueryMainJwt).toEqual([]);
  });
});
