import { expect, test } from "@playwright/test";

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";

interface TimelineEntry {
  seq: number;
  kind: string;
  method: string;
  path: string;
  fullPath: string;
  hasTicket: boolean;
  ticket: string | null;
  hasMainJwt?: boolean;
}

interface E2eStateSnapshot {
  mediaTicketCount: number;
  issuedMediaTickets: string[];
  observedQueryMainJwt: string[];
  requestTimeline: TimelineEntry[];
}

function assertScopedTicketUrl(rawUrl: string | null | undefined, label: string): string {
  expect(rawUrl, `${label} must have a non-empty URL`).toBeTruthy();
  const url = new URL(rawUrl!, "http://127.0.0.1:3199");
  expect(url.href, `${label} must never leak main JWT`).not.toContain(MAIN_JWT);
  expect(url.searchParams.get("token"), `${label} must not use ?token=`).toBeNull();
  expect(url.searchParams.get("access_token"), `${label} must not use ?access_token=`).toBeNull();

  const ticket = url.searchParams.get("ticket");
  expect(ticket, `${label} must carry scoped ?ticket=`).toBeTruthy();
  expect(ticket).not.toBe(MAIN_JWT);

  const parts = ticket!.split(".");
  expect(parts.length, `${label} ticket must be a 3-segment JWT`).toBe(3);
  const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { scope?: string };
  expect(payload.scope, `${label} ticket scope must be media_ticket`).toBe("media_ticket");
  return ticket!;
}

test.use({ locale: "zh-CN" });

test.describe("Studio media-ticket cold-start gating & renewal rotation", () => {
  test("mints media ticket before media requests and signs cover, video & bundle URLs without main JWT", async ({
    page,
    request,
  }) => {
    await request.post("/api/__e2e/state", {
      data: { mediaTicketDelayMs: 250, mediaTicketTtlSec: 900, nextMediaTicketTtlSec: 900 },
    });

    await page.addInitScript(
      ({ token, refresh }) => {
        localStorage.setItem("dr_locale", "zh-CN");
        localStorage.setItem("dr_token", token);
        localStorage.setItem("dr_refresh_token", refresh);
        sessionStorage.removeItem("memento_studio_active_tab");
      },
      { token: MAIN_JWT, refresh: REFRESH_JWT },
    );

    await page.goto("/studio");

    // Storyboard tab renders shot image & clip video only after scoped ticket is minted
    const shotImg = page.locator('img[src*="/api/studio/assets"]').first();
    await expect(shotImg).toBeVisible({ timeout: 15_000 });
    const shotImgSrc = await shotImg.getAttribute("src");
    const firstTicket = assertScopedTicketUrl(shotImgSrc, "storyboard shot image");

    const shotVideo = page.locator('video[src*="/api/studio/assets"]').first();
    await expect(shotVideo).toBeAttached({ timeout: 15_000 });
    const shotVideoSrc = await shotVideo.getAttribute("src");
    expect(assertScopedTicketUrl(shotVideoSrc, "storyboard shot clip")).toBe(firstTicket);

    // Switch to Screening tab and inspect master video player + original download link
    await page.getByRole("button", { name: /^(成片放映|Screening)$/ }).click();
    const masterVideo = page.locator('video[src*="/api/studio/episodes/ep-e2e-1/latest-video"]').first();
    await expect(masterVideo).toBeAttached({ timeout: 15_000 });
    const screeningVideoTicket = assertScopedTicketUrl(await masterVideo.getAttribute("src"), "screening master video");

    const videoDownloadLink = page.locator('a[download][href*="/api/studio/episodes/ep-e2e-1/latest-video"]').first();
    await expect(videoDownloadLink).toBeAttached({ timeout: 15_000 });
    const screeningDlTicket = assertScopedTicketUrl(
      await videoDownloadLink.getAttribute("href"),
      "screening video download",
    );

    // Switch to Publish tab and inspect cover images & bundle.zip download link
    await page.getByRole("button", { name: /^(多平台分发|Publish)$/ }).last().click();
    const coverImg = page.locator('img[src*="/api/studio/assets"][src*="cover-1.png"]').first();
    await expect(coverImg).toBeVisible({ timeout: 15_000 });
    const coverTicket = assertScopedTicketUrl(await coverImg.getAttribute("src"), "publish cover image");

    const bundleLink = page.locator('a[download][href*="/publish/bundle.zip"]').first();
    await expect(bundleLink).toBeVisible({ timeout: 15_000 });
    const bundleHref = await bundleLink.getAttribute("href");
    const bundleTicket = assertScopedTicketUrl(bundleHref, "publish bundle.zip link");

    // Verify cold-start ordering on the server timeline: media_ticket minted before any studio media request
    const state = (await (await request.get("/api/__e2e/state")).json()) as E2eStateSnapshot;
    expect(state.observedQueryMainJwt).toEqual([]);
    expect(state.mediaTicketCount).toBeGreaterThanOrEqual(1);
    expect(state.issuedMediaTickets).toContain(firstTicket);
    expect(state.issuedMediaTickets).toContain(screeningVideoTicket);
    expect(state.issuedMediaTickets).toContain(screeningDlTicket);
    expect(state.issuedMediaTickets).toContain(coverTicket);
    expect(state.issuedMediaTickets).toContain(bundleTicket);

    const firstTicketEvent = state.requestTimeline.find((e) => e.kind === "media_ticket");
    const mediaEvents = state.requestTimeline.filter((e) =>
      ["studio_asset", "studio_video", "studio_bundle"].includes(e.kind),
    );
    expect(firstTicketEvent, "media_ticket event must exist in timeline").toBeTruthy();
    expect(mediaEvents.length, "at least one studio media request must have occurred").toBeGreaterThan(0);

    for (const ev of mediaEvents) {
      expect(ev.seq, `media request ${ev.fullPath} fired before /api/auth/media-ticket`).toBeGreaterThan(
        firstTicketEvent!.seq,
      );
      expect(ev.hasTicket, `media request ${ev.fullPath} must include ?ticket=`).toBe(true);
      expect(ev.hasMainJwt, `media request ${ev.fullPath} must never include main JWT`).toBe(false);
    }
  });

  test("rotates short-lived media ticket and refreshes publish bundle.zip link to the new ticket", async ({
    page,
    request,
  }) => {
    // Issue a short 4-second first ticket so startMediaTicketRenewal rotates around ~2.7s
    await request.post("/api/__e2e/state", {
      data: { mediaTicketDelayMs: 0, mediaTicketTtlSec: 4, nextMediaTicketTtlSec: 900 },
    });

    await page.addInitScript(
      ({ token, refresh }) => {
        localStorage.setItem("dr_locale", "zh-CN");
        localStorage.setItem("dr_token", token);
        localStorage.setItem("dr_refresh_token", refresh);
      },
      { token: MAIN_JWT, refresh: REFRESH_JWT },
    );

    await page.goto("/studio?tab=publish");

    const bundleLink = page.locator('a[download][href*="/publish/bundle.zip"]').first();
    await expect(bundleLink).toBeVisible({ timeout: 15_000 });

    // Capture initial signed bundle.zip ticket
    let initialTicket = "";
    await expect
      .poll(
        async () => {
          const href = await bundleLink.getAttribute("href");
          if (!href) return "";
          const parsed = new URL(href, "http://127.0.0.1:3199");
          initialTicket = parsed.searchParams.get("ticket") || "";
          return initialTicket;
        },
        { timeout: 10_000 },
      )
      .not.toBe("");
    assertScopedTicketUrl(await bundleLink.getAttribute("href"), "initial bundle.zip link");

    // Wait for automatic renewal rotation and verify bundle.zip href updates to a fresh scoped ticket
    let rotatedHref = "";
    let rotatedTicket = "";
    await expect
      .poll(
        async () => {
          const href = (await bundleLink.getAttribute("href")) || "";
          if (!href) return false;
          const t = new URL(href, "http://127.0.0.1:3199").searchParams.get("ticket") || "";
          if (t && t !== initialTicket) {
            rotatedHref = href;
            rotatedTicket = t;
            return true;
          }
          return false;
        },
        { timeout: 12_000 },
      )
      .toBe(true);

    expect(rotatedTicket).not.toBe(initialTicket);
    assertScopedTicketUrl(rotatedHref, "rotated bundle.zip link");

    // Confirm rotated bundle.zip link actually downloads a valid ZIP without Authorization header
    const zipResp = await request.get(rotatedHref);
    expect(zipResp.status()).toBe(200);
    expect(zipResp.headers()["content-type"]).toContain("application/zip");
    const zipBuf = await zipResp.body();
    expect(zipBuf.byteLength).toBeGreaterThanOrEqual(22);

    const state = (await (await request.get("/api/__e2e/state")).json()) as E2eStateSnapshot;
    expect(state.mediaTicketCount).toBeGreaterThanOrEqual(2);
    expect(state.observedQueryMainJwt).toEqual([]);
  });
});
