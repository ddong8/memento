import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildMacUpdaterScript,
  DEFAULT_OFFICIAL_SERVER_URL,
  DesktopUpdateController,
  GITHUB_RELEASES_LATEST_URL,
  isLoopbackUrl,
  performMacUpdateInstall,
  resolveFallbackDownloadUrl,
  resolveUpdateFeeds,
  type AutoUpdaterLike,
  type DownloadedUpdateInfo,
  type UpdateFeedOption,
} from "../src/updater";

class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  feeds: UpdateFeedOption[] = [];
  checkMock = vi.fn<() => Promise<{ isUpdateAvailable?: boolean } | null | undefined>>();
  downloadMock = vi.fn<() => Promise<unknown>>();
  quitAndInstallMock = vi.fn<(isSilent?: boolean, isForceRunAfter?: boolean) => void>();

  setFeedURL(options: UpdateFeedOption): void {
    this.feeds.push(options);
  }
  checkForUpdates(): Promise<{ isUpdateAvailable?: boolean } | null | undefined> {
    return this.checkMock();
  }
  downloadUpdate(): Promise<unknown> {
    return this.downloadMock();
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.quitAndInstallMock(isSilent, isForceRunAfter);
  }
}

describe("desktop updater (standalone feed, quit install, safe macOS script)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("routes standalone loopback servers to official update feed + GitHub Releases fallback", () => {
    expect(isLoopbackUrl("http://127.0.0.1:8770")).toBe(true);
    expect(isLoopbackUrl("http://localhost:8770")).toBe(true);
    expect(isLoopbackUrl("https://mem.ihasy.com")).toBe(false);

    const standaloneFeeds = resolveUpdateFeeds("http://127.0.0.1:8770", DEFAULT_OFFICIAL_SERVER_URL);
    expect(standaloneFeeds[0]).toEqual({ provider: "generic", url: "https://mem.ihasy.com/api/system/update" });
    expect(standaloneFeeds[1]).toEqual({ provider: "github", owner: "ddong8", repo: "memento" });

    const enterpriseFeeds = resolveUpdateFeeds("https://memento.corp.example.com/", DEFAULT_OFFICIAL_SERVER_URL);
    expect(enterpriseFeeds[0]).toEqual({ provider: "generic", url: "https://memento.corp.example.com/api/system/update" });
    expect(enterpriseFeeds[1]).toEqual({ provider: "github", owner: "ddong8", repo: "memento" });

    expect(resolveFallbackDownloadUrl("http://127.0.0.1:8770", DEFAULT_OFFICIAL_SERVER_URL)).toBe(GITHUB_RELEASES_LATEST_URL);
    expect(resolveFallbackDownloadUrl("http://localhost:8770", DEFAULT_OFFICIAL_SERVER_URL)).toBe(GITHUB_RELEASES_LATEST_URL);
    expect(resolveFallbackDownloadUrl("https://memento.corp.example.com/")).toBe("https://memento.corp.example.com/download");
  });

  it("builds macOS updater script with argv + quoted form of (no shell/AppleScript injection)", () => {
    const script = buildMacUpdaterScript("Authority=Developer ID Application");
    expect(script).toContain('osascript - "$SRC_APP" "$TARGET_APP" <<\'APPLESCRIPT\'');
    expect(script).toContain("quoted form of targetApp");
    expect(script).toContain("quoted form of srcApp");
    expect(script).toContain("Authority=Developer ID Application");
    expect(script).not.toContain('osascript -e "do shell script');
  });

  it("performMacUpdateInstall unzips asynchronously and runs graceful shutdown before spawning updater & exiting", async () => {
    const work = mkdtempSync(join(tmpdir(), "memento-upd-"));
    tempDirs.push(work);
    const zipPath = join(work, "update.zip");
    writeFileSync(zipPath, "fake-zip");

    const order: string[] = [];
    const spawnFn = vi.fn((_cmd: string, args: readonly string[]) => {
      order.push("spawn");
      // Verify generated updater.sh exists and is executable-ready
      expect(existsSync(args[0]!)).toBe(true);
      expect(readFileSync(args[0]!, "utf8")).toContain("quoted form of targetApp");
      return { unref: vi.fn() } as unknown as ChildProcess;
    });

    const ok = await performMacUpdateInstall(
      { version: "1.0.200", downloadedFile: zipPath },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/My \"Quoted\" Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        prepareForExit: async () => {
          order.push("prepareForExit:start");
          await new Promise((r) => setTimeout(r, 15));
          order.push("prepareForExit:done");
        },
        shutdownTimeoutMs: 1000,
        quitAndInstallFallback: vi.fn(),
        exitProcess: (code) => {
          order.push(`exit:${code}`);
        },
        unzipFn: async (_zip, dir) => {
          order.push("unzip");
          mkdirSync(join(dir, "Memento.app"), { recursive: true });
        },
        spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
      },
    );

    expect(ok).toBe(true);
    expect(order).toEqual(["unzip", "prepareForExit:start", "prepareForExit:done", "spawn", "exit:0"]);
  });

  it("macOS quit-time install triggers reliably after choosing 'Later' and re-prompts on manual re-check", async () => {
    const fakeUpdater = new FakeAutoUpdater();
    fakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: true });
    fakeUpdater.downloadMock.mockResolvedValue(undefined);

    // 1st dialog: "发现新版本" -> 立即下载 (0)
    // 2nd dialog: "已下载" -> 稍后 (1)
    // 3rd dialog (manual re-check): "已下载" -> 稍后 (1)
    const showMessageBox = vi
      .fn()
      .mockResolvedValueOnce({ response: 0 })
      .mockResolvedValueOnce({ response: 1 })
      .mockResolvedValueOnce({ response: 1 });
    const installMac = vi.fn(async () => {});
    const openExternal = vi.fn();
    let quitting = false;

    const controller = new DesktopUpdateController({
      platform: "darwin",
      isPackaged: () => true,
      getVersion: () => "1.0.193",
      getServerUrl: () => "http://127.0.0.1:8770",
      getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
      autoUpdater: fakeUpdater,
      showMessageBox,
      showNotification: vi.fn(),
      openExternal,
      setProgressBar: vi.fn(),
      setTrayTooltip: vi.fn(),
      refreshTray: vi.fn(),
      runningAgentTasks: async () => 0,
      getSystemIdleTime: () => 0,
      isWindowFocused: () => true,
      idleInstallSeconds: 300,
      isQuitting: () => quitting,
      markQuitting: () => {
        quitting = true;
      },
      prepareForExit: async () => {},
      installMac,
      onPendingUpdateChange: vi.fn(),
    });

    controller.init(0);
    await controller.checkForUpdates(true);

    // Emit update-available -> user accepts download -> emit update-downloaded -> user clicks "Later"
    const info: DownloadedUpdateInfo = { version: "1.0.194", downloadedFile: "/tmp/update.zip" };
    fakeUpdater.emit("update-available", info);
    await new Promise((r) => setTimeout(r, 10));
    fakeUpdater.emit("update-downloaded", info);
    await new Promise((r) => setTimeout(r, 10));

    expect(installMac).not.toHaveBeenCalled();
    expect(controller.hasDownloadedUpdate).toBe(true);

    // Manual "检查更新" again after choosing "Later" must immediately re-open the install prompt
    await controller.checkForUpdates(true);
    expect(showMessageBox).toHaveBeenCalledTimes(3);
    expect(showMessageBox.mock.calls[2]?.[0]?.message).toContain("1.0.194");

    // Simulate app quit (before-quit): must intercept and trigger macOS install even if quitting flag was flipped
    quitting = true;
    const preventDefault = vi.fn();
    const intercepted = controller.handleBeforeQuit(preventDefault);
    expect(intercepted).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(installMac).toHaveBeenCalledTimes(1);
    expect(installMac).toHaveBeenCalledWith(info);

    // Second before-quit must not re-enter install
    const secondPrevent = vi.fn();
    expect(controller.handleBeforeQuit(secondPrevent)).toBe(false);
    expect(secondPrevent).not.toHaveBeenCalled();

    controller.dispose();
  });

  it("falls back to GitHub Releases feed when primary feed fails, and opens GitHub Releases on standalone download error", async () => {
    const fakeUpdater = new FakeAutoUpdater();
    fakeUpdater.checkMock
      .mockRejectedValueOnce(new Error("primary feed timeout"))
      .mockResolvedValueOnce({ isUpdateAvailable: true });
    fakeUpdater.downloadMock.mockRejectedValueOnce(new Error("ECONNRESET"));

    const showMessageBox = vi
      .fn()
      .mockResolvedValueOnce({ response: 0 }) // 立即下载
      .mockResolvedValueOnce({ response: 0 }); // 在浏览器中下载
    const openExternal = vi.fn();

    const controller = new DesktopUpdateController({
      platform: "win32",
      isPackaged: () => true,
      getVersion: () => "1.0.193",
      getServerUrl: () => "http://127.0.0.1:8770",
      getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
      autoUpdater: fakeUpdater,
      showMessageBox,
      showNotification: vi.fn(),
      openExternal,
      setProgressBar: vi.fn(),
      setTrayTooltip: vi.fn(),
      refreshTray: vi.fn(),
      runningAgentTasks: async () => 0,
      getSystemIdleTime: () => 0,
      isWindowFocused: () => true,
      idleInstallSeconds: 300,
      isQuitting: () => false,
      markQuitting: vi.fn(),
      prepareForExit: async () => {},
      installMac: async () => {},
      onPendingUpdateChange: vi.fn(),
    });

    controller.init(0);
    await new Promise((r) => setTimeout(r, 10));
    fakeUpdater.feeds.length = 0;
    fakeUpdater.checkMock.mockReset();
    fakeUpdater.checkMock
      .mockRejectedValueOnce(new Error("official down"))
      .mockResolvedValueOnce({ isUpdateAvailable: true });

    await controller.checkForUpdates(true);
    expect(fakeUpdater.feeds).toEqual([
      { provider: "generic", url: "https://mem.ihasy.com/api/system/update" },
      { provider: "github", owner: "ddong8", repo: "memento" },
    ]);

    fakeUpdater.emit("update-available", { version: "1.0.195" });
    await new Promise((r) => setTimeout(r, 20));
    expect(openExternal).toHaveBeenCalledWith(GITHUB_RELEASES_LATEST_URL);

    controller.dispose();
  });
});
