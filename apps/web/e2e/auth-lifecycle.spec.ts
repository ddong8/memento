import { expect, test } from "@playwright/test";

test.describe("Auth lifecycle, security headers & logout revocation", () => {
  test.beforeEach(async ({ request }) => {
    await request.post("/api/__e2e/state");
  });

  test("serves baseline anti-clickjacking & MIME security headers on login", async ({ request }) => {
    const resp = await request.get("/auth/login");
    expect(resp.status()).toBe(200);
    const headers = resp.headers();
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  });

  test("signs in via form, primes short-lived media ticket, and revokes token on logout", async ({ page, request }) => {
    await page.goto("/auth/login");

    const emailInput = page.locator('input[type="email"], input[autocomplete="email"], input[placeholder*="email" i], input[placeholder*="邮箱"]').first();
    const passwordInput = page.locator('input[type="password"]').first();
    await expect(emailInput).toBeVisible();
    await expect(passwordInput).toBeVisible();

    await emailInput.fill("e2e@memento.test");
    await passwordInput.fill("e2e-secret-pass");
    await page.locator('button[type="submit"]').first().click();

    await page.waitForURL(/\/ask/, { timeout: 20_000 });

    const storedToken = await page.evaluate(() => localStorage.getItem("dr_token"));
    expect(storedToken).toBeTruthy();

    // Wait briefly for AuthProvider background media-ticket priming
    await expect
      .poll(async () => {
        const st = await (await request.get("/api/__e2e/state")).json();
        return st.mediaTicketCount as number;
      }, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(1);

    // Confirm HttpOnly media ticket cookie was set by /api/auth/media-ticket
    const cookies = await page.context().cookies();
    const mediaCookie = cookies.find((c) => c.name === "memento_media_ticket");
    expect(mediaCookie).toBeTruthy();
    expect(mediaCookie?.httpOnly).toBe(true);

    // Trigger server-side revocation + client session clear (same flow as AuthProvider.logout)
    await page.evaluate(async () => {
      const tok = localStorage.getItem("dr_token");
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
        headers: tok ? { Authorization: `Bearer ${tok}` } : {},
      });
      localStorage.removeItem("dr_token");
      localStorage.removeItem("dr_refresh_token");
    });

    const stateAfter = await (await request.get("/api/__e2e/state")).json();
    expect(stateAfter.logoutCount).toBeGreaterThanOrEqual(1);
    expect(stateAfter.revokedCount).toBeGreaterThanOrEqual(1);
    expect(stateAfter.observedQueryMainJwt).toEqual([]);

    // Confirm revoked token is rejected by /api/auth/me
    const revokedResp = await request.get("/api/auth/me", {
      headers: { Authorization: `Bearer ${storedToken}` },
    });
    expect(revokedResp.status()).toBe(401);

    // Navigating to a protected route with cleared/revoked credentials lands on /auth/login.
    // Open a clean tab in the same browser context (shared localStorage/cookies) so in-flight
    // 401 redirects from the already-open /ask tab cannot race with page.goto("/ask").
    const freshPage = await page.context().newPage();
    try {
      await freshPage.goto("/ask", { waitUntil: "commit" });
      await freshPage.waitForURL(/\/auth\/login/, { timeout: 15_000 });
    } finally {
      await freshPage.close();
    }
  });
});
