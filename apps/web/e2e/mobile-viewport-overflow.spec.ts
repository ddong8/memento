import { expect, test } from "@playwright/test";

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";

const MOBILE_VIEWPORTS = [
  { name: "320px", width: 320, height: 667 },
  { name: "390px", width: 390, height: 844 },
];

test.describe("SSR HTML & mobile viewport overflow guards", () => {
  test("delivers meaningful SSR HTML for landing, privacy and public share before JS hydration", async ({ request }) => {
    const landingRes = await request.get("/");
    expect(landingRes.status()).toBe(200);
    const landingHtml = await landingRes.text();
    expect(landingHtml).toContain("Memento");

    const privacyRes = await request.get("/privacy");
    expect(privacyRes.status()).toBe(200);
    const privacyHtml = await privacyRes.text();
    expect(privacyHtml).toContain("隐私政策");

    const shareRes = await request.get("/s/xss-demo");
    expect(shareRes.status()).toBe(200);
  });

  for (const vp of MOBILE_VIEWPORTS) {
    test(`has zero horizontal overflow at ${vp.name} across public & authenticated routes`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });

      for (const route of ["/", "/auth/login", "/privacy", "/s/xss-demo"]) {
        await page.goto(route, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(400);
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        expect(
          overflow.scrollWidth,
          `Route ${route} overflowed horizontally at ${vp.name}: scrollWidth=${overflow.scrollWidth}, innerWidth=${overflow.innerWidth}`,
        ).toBeLessThanOrEqual(overflow.innerWidth + 1);
      }

      await page.addInitScript(
        ({ token, refresh }) => {
          localStorage.setItem("dr_token", token);
          localStorage.setItem("dr_refresh_token", refresh);
        },
        { token: MAIN_JWT, refresh: REFRESH_JWT },
      );

      for (const route of ["/ask", "/memory"]) {
        await page.goto(route, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(500);
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        expect(
          overflow.scrollWidth,
          `Auth route ${route} overflowed horizontally at ${vp.name}: scrollWidth=${overflow.scrollWidth}, innerWidth=${overflow.innerWidth}`,
        ).toBeLessThanOrEqual(overflow.innerWidth + 1);
      }
    });
  }
});
