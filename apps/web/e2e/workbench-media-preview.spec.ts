import { expect, test } from "@playwright/test";

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";

function assertScopedRelayUrl(
  rawUrl: string | null | undefined,
  expectedFilename: string,
  allowedDevices: string[] = ["dev-mac-1"],
): string {
  expect(rawUrl, `relay URL for ${expectedFilename} must be present`).toBeTruthy();
  const url = new URL(rawUrl!, "http://127.0.0.1:3199");
  const matchedDevice = allowedDevices.some((dev) =>
    url.pathname.includes(`/api/devices/${dev}/files/stream/${expectedFilename}`),
  );
  expect(
    matchedDevice,
    `must target device relay route (${allowedDevices.join("|")}) for ${expectedFilename}, got ${url.pathname}`,
  ).toBe(true);
  expect(url.href, "must never leak main JWT in URL").not.toContain(MAIN_JWT);
  expect(url.searchParams.get("token"), "must not use ?token=").toBeNull();
  expect(url.searchParams.get("access_token"), "must not use ?access_token=").toBeNull();

  const ticket = url.searchParams.get("ticket");
  expect(ticket, `relay URL for ${expectedFilename} must carry scoped ?ticket=`).toBeTruthy();
  const parts = ticket!.split(".");
  expect(parts.length).toBe(3);
  const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { scope?: string };
  expect(payload.scope).toBe("media_ticket");
  return url.href;
}

test.use({ locale: "zh-CN" });

test.describe("Workbench & conversation artifact relay preview, lightbox & downloads", () => {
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

  test("renders device-relayed media with scoped ?ticket=, supports lightbox zoom/download and video download", async ({
    page,
    request,
  }) => {
    // 1280x800 auto-opens the docked workbench panel upon media discovery
    await page.goto("/ask?id=conv-e2e-workbench-media");

    // Wait for docked workbench image stage to mount with the device-relayed preview image
    const stageImg = page.locator('[data-workbench-image-stage="true"] img').first();
    await expect(stageImg).toBeVisible({ timeout: 15_000 });

    const stageSrc = await stageImg.getAttribute("src");
    assertScopedRelayUrl(stageSrc, "architecture-preview.png");

    // Verify image actually decoded through the relay with the scoped ticket
    await expect
      .poll(async () =>
        stageImg.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0),
      )
      .toBe(true);

    // Click workbench stage image to open fullscreen ImageViewerModal lightbox
    await page.locator('[data-workbench-image-stage="true"] [role="button"]').first().click();
    const lightbox = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "下载原图" }) });
    await expect(lightbox).toBeVisible({ timeout: 10_000 });

    const modalImg = lightbox.locator("img").first();
    await expect(modalImg).toBeVisible();
    const modalImgSrc = await modalImg.getAttribute("src");
    assertScopedRelayUrl(modalImgSrc, "architecture-preview.png");
    await expect
      .poll(async () =>
        modalImg.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0),
      )
      .toBe(true);

    // Exercise zoom-in control inside lightbox
    await lightbox.getByRole("button", { name: "放大", exact: true }).click();
    await expect(lightbox.getByText("125%")).toBeVisible();

    // Exercise download button in lightbox and verify relayed fetch succeeds with scoped ?ticket=
    const downloadReqPromise = page.waitForRequest(
      (req) =>
        req.url().includes("/api/devices/dev-mac-1/files/stream/architecture-preview.png") &&
        req.url().includes("ticket="),
    );
    const downloadRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/devices/dev-mac-1/files/stream/architecture-preview.png") &&
        res.url().includes("ticket="),
    );
    await lightbox.getByRole("button", { name: "下载原图" }).click();
    const dlReq = await downloadReqPromise;
    const dlRes = await downloadRespPromise;
    assertScopedRelayUrl(dlReq.url(), "architecture-preview.png");
    expect(dlRes.status()).toBe(200);
    expect(dlRes.headers()["content-type"]).toContain("image/png");

    // Close lightbox
    await lightbox.getByRole("button", { name: "关闭预览" }).click();
    await expect(lightbox).toBeHidden();

    // Switch workbench playlist to the relayed video artifact and verify video src + download link
    const videoPlaylistBtn = page.locator("aside button").filter({ hasText: /演示视频|demo-clip\.mp4/ }).first();
    await expect(videoPlaylistBtn).toBeVisible();
    await videoPlaylistBtn.click();

    const wbVideo = page.locator("aside video").first();
    await expect(wbVideo).toBeAttached({ timeout: 15_000 });
    await expect
      .poll(async () => (await wbVideo.getAttribute("src")) || "", { timeout: 10_000 })
      .toContain("/api/devices/dev-mac-1/files/stream/demo-clip.mp4");
    assertScopedRelayUrl(await wbVideo.getAttribute("src"), "demo-clip.mp4");

    const wbVideoDownload = page.locator('aside a[download][href*="/files/stream/demo-clip.mp4"]').first();
    await expect(wbVideoDownload).toBeAttached({ timeout: 10_000 });
    const videoDownloadUrl = assertScopedRelayUrl(await wbVideoDownload.getAttribute("href"), "demo-clip.mp4");

    // Verify the video download link works directly without Authorization header
    const videoDlResp = await request.get(videoDownloadUrl);
    expect(videoDlResp.status()).toBe(200);
    expect(videoDlResp.headers()["content-type"]).toContain("video/mp4");

    // Verify conversation inline archive download link also targets relay without main JWT and downloads cleanly
    const zipLink = page.locator('a[download][href*="/files/stream/release-bundle.zip"]').first();
    await expect(zipLink).toBeVisible({ timeout: 10_000 });
    const zipHref = await zipLink.getAttribute("href");
    expect(zipHref).toBeTruthy();
    expect(zipHref!).not.toContain(MAIN_JWT);
    const zipAbsUrl = assertScopedRelayUrl(zipHref, "release-bundle.zip", ["dev-mac-1", "auto"]);
    const zipResp = await request.get(zipAbsUrl);
    expect(zipResp.status()).toBe(200);
    expect(zipResp.headers()["content-type"]).toContain("application/zip");

    // Confirm zero main-JWT query leaks across the entire workflow
    const state = await (await request.get("/api/__e2e/state")).json();
    expect(state.observedQueryMainJwt).toEqual([]);
  });
});
