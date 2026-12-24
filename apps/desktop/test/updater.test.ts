import { execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildMacUpdaterScript,
  DEFAULT_OFFICIAL_SERVER_URL,
  DesktopUpdateController,
  EXPECTED_MAC_BUNDLE_ID,
  formatReleaseNotesPlainText,
  formatUpdaterError,
  GITHUB_RELEASES_LATEST_URL,
  isLoopbackUrl,
  parseMacInfoPlistXml,
  performMacUpdateInstall,
  resolveFallbackDownloadUrl,
  resolveUpdateFeeds,
  type AutoUpdaterLike,
  type DesktopUpdateProgress,
  type DownloadedUpdateInfo,
  type UpdateFeedOption,
} from "../src/updater";

function makeValidPlistXml(bundleId = EXPECTED_MAC_BUNDLE_ID, version = "1.0.200"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
</dict>
</plist>
`;
}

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

  it("builds atomic macOS updater script with elevated codesign inside admin block, argv + quoted form of, rollback, 120s timeout, and RELAUNCH control", () => {
    const script = buildMacUpdaterScript("Authority=Developer ID Application");
    expect(script).toContain('osascript - "$SRC_APP" "$TARGET_APP" "$DEV_AUTH" <<\'APPLESCRIPT\'');
    expect(script).toContain("quoted form of targetApp");
    expect(script).toContain("quoted form of srcApp");
    expect(script).toContain("quoted form of newApp");
    expect(script).toContain("quoted form of bakApp");
    expect(script).toContain("quoted form of devAuth");
    expect(script).toContain("Authority=Developer ID Application");
    expect(script).toContain('NEW_APP="${TARGET_APP}.new"');
    expect(script).toContain('BAK_APP="${TARGET_APP}.bak"');
    expect(script).toContain('ditto "$SRC_APP" "$NEW_APP"');
    expect(script).toContain('mv "$TARGET_APP" "$BAK_APP"');
    expect(script).toContain('mv "$NEW_APP" "$TARGET_APP"');
    expect(script).toContain('mv "$BAK_APP" "$TARGET_APP"');
    expect(script).toContain('if [ "$WAIT_COUNT" -ge 120 ]; then');
    expect(script).not.toContain('if [ "$WAIT_COUNT" -ge 45 ]; then');
    expect(script).not.toContain('osascript -e "do shell script');

    // Elevated branch MUST execute codesign inside the administrator-privileged AppleScript block,
    // never silently outside after privilege elevation ends.
    const appleStart = script.indexOf("<<'APPLESCRIPT'");
    const appleEnd = script.indexOf("\nAPPLESCRIPT\n", appleStart);
    expect(appleStart).toBeGreaterThan(-1);
    expect(appleEnd).toBeGreaterThan(appleStart);
    const appleBlock = script.slice(appleStart, appleEnd);
    expect(appleBlock).toContain("codesign -dv ");
    expect(appleBlock).toContain("codesign --force --deep -s - -r=");
    expect(appleBlock).toContain("do shell script cmd with administrator privileges");
    // No duplicate post-if codesign running outside the elevated branch
    const afterElseEnd = script.slice(script.lastIndexOf(") && SWAP_OK=1"));
    expect(afterElseEnd).not.toContain("codesign --force");

    // Relaunch is governed by 5th argument RELAUNCH (default 1, 0 skips open)
    expect(script).toContain('RELAUNCH="${5:-1}"');
    expect(script).toContain('if [ "$RELAUNCH" = "1" ]; then');
  });

  it.skipIf(process.platform === "win32")("macOS atomic swap script replaces valid bundles cleanly and preserves original bundle when candidate is corrupt", () => {
    const work = mkdtempSync(join(tmpdir(), "memento-atomic-"));
    tempDirs.push(work);

    // Stub `open` and `codesign` via PATH so the real shell script runs cleanly without launching GUI apps
    const fakeBin = join(work, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "open"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(fakeBin, "codesign"), "#!/bin/sh\necho 'Authority=Developer ID Application'\nexit 0\n", { mode: 0o755 });
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` };

    const targetApp = join(work, "Memento.app");
    mkdirSync(join(targetApp, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(targetApp, "Contents", "Info.plist"), "v1");
    writeFileSync(join(targetApp, "Contents", "MacOS", "Memento"), "bin-v1");

    // 1) Corrupt candidate missing Info.plist must NOT delete or corrupt the existing app
    const corruptSrc = join(work, "corrupt.app");
    mkdirSync(join(corruptSrc, "Contents", "MacOS"), { recursive: true });
    const shCorrupt = join(work, "upd-corrupt.sh");
    writeFileSync(shCorrupt, buildMacUpdaterScript("Authority=Developer ID Application"), { mode: 0o755 });
    execFileSync("/bin/sh", [shCorrupt, "99999999", corruptSrc, targetApp, ""], { env });
    expect(readFileSync(join(targetApp, "Contents", "Info.plist"), "utf8")).toBe("v1");
    expect(existsSync(`${targetApp}.new`)).toBe(false);
    expect(existsSync(`${targetApp}.bak`)).toBe(false);

    // 2) Valid candidate atomically replaces target and cleans up .new/.bak
    const validSrc = join(work, "valid.app");
    mkdirSync(join(validSrc, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(validSrc, "Contents", "Info.plist"), "v2");
    writeFileSync(join(validSrc, "Contents", "MacOS", "Memento"), "bin-v2");
    const shValid = join(work, "upd-valid.sh");
    writeFileSync(shValid, buildMacUpdaterScript("Authority=Developer ID Application"), { mode: 0o755 });
    execFileSync("/bin/sh", [shValid, "99999999", validSrc, targetApp, ""], { env });
    expect(readFileSync(join(targetApp, "Contents", "Info.plist"), "utf8")).toBe("v2");
    expect(readFileSync(join(targetApp, "Contents", "MacOS", "Memento"), "utf8")).toBe("bin-v2");
    expect(existsSync(`${targetApp}.new`)).toBe(false);
    expect(existsSync(`${targetApp}.bak`)).toBe(false);
  });

  it("win32 and linux handleBeforeQuit intercepts quit, runs prepareForExit cleanup, and calls quitAndInstall(true, false)", async () => {
    for (const platform of ["win32", "linux"] as const) {
      const fakeUpdater = new FakeAutoUpdater();
      fakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: true });
      fakeUpdater.downloadMock.mockResolvedValue(undefined);

      const order: string[] = [];
      fakeUpdater.quitAndInstallMock.mockImplementation((isSilent, isForceRunAfter) => {
        order.push(`quitAndInstall:${String(isSilent)}:${String(isForceRunAfter)}`);
      });

      const controller = new DesktopUpdateController({
        platform,
        isPackaged: () => true,
        getVersion: () => "1.0.213",
        getServerUrl: () => "https://mem.ihasy.com",
        getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
        autoUpdater: fakeUpdater,
        showMessageBox: vi.fn().mockResolvedValue({ response: 1 }),
        showNotification: vi.fn(),
        openExternal: vi.fn(),
        setProgressBar: vi.fn(),
        setTrayTooltip: vi.fn(),
        refreshTray: vi.fn(),
        runningAgentTasks: async () => 0,
        getSystemIdleTime: () => 0,
        isWindowFocused: () => true,
        idleInstallSeconds: 300,
        isQuitting: () => false,
        markQuitting: () => order.push("markQuitting"),
        unmarkQuitting: vi.fn(),
        prepareForExit: async () => {
          order.push("prepareForExit:start");
          await new Promise((r) => setTimeout(r, 10));
          order.push("prepareForExit:done");
        },
        installMac: vi.fn(async () => true),
        onPendingUpdateChange: vi.fn(),
      });

      controller.init(0);
      fakeUpdater.emit("update-downloaded", { version: "1.0.214" });
      await new Promise((r) => setTimeout(r, 10));

      const preventDefault = vi.fn();
      expect(controller.handleBeforeQuit(preventDefault)).toBe(true);
      expect(preventDefault).toHaveBeenCalledTimes(1);

      // Re-entrant before-quit emitted by quitAndInstall must pass through
      const secondPrevent = vi.fn();
      expect(controller.handleBeforeQuit(secondPrevent)).toBe(false);
      expect(secondPrevent).not.toHaveBeenCalled();

      await new Promise((r) => setTimeout(r, 30));
      expect(order).toEqual([
        "markQuitting",
        "prepareForExit:start",
        "prepareForExit:done",
        "quitAndInstall:true:false",
      ]);
      controller.dispose();
    }
  });

  it("performMacUpdateInstall unzips asynchronously and runs graceful shutdown before spawning updater & exiting", async () => {
    const work = mkdtempSync(join(tmpdir(), "memento-upd-"));
    tempDirs.push(work);
    const zipPath = join(work, "update.zip");
    writeFileSync(zipPath, "fake-zip");

    const order: string[] = [];
    let spawnedArgs: readonly string[] = [];
    const spawnFn = vi.fn((_cmd: string, args: readonly string[]) => {
      order.push("spawn");
      spawnedArgs = args;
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
          mkdirSync(join(dir, "Memento.app", "Contents", "MacOS"), { recursive: true });
          writeFileSync(join(dir, "Memento.app", "Contents", "Info.plist"), makeValidPlistXml(EXPECTED_MAC_BUNDLE_ID, "1.0.200"));
        },
        spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
      },
    );

    expect(ok).toBe(true);
    expect(order).toEqual(["unzip", "prepareForExit:start", "prepareForExit:done", "spawn", "exit:0"]);
    expect(spawnedArgs[5]).toBe("1");
  });

  it("enforces SHA-256 and Info.plist Bundle ID / version integrity checks on fallback and tampered macOS updates", async () => {
    const work = mkdtempSync(join(tmpdir(), "memento-upd-sec-"));
    tempDirs.push(work);
    const cacheDir = join(work, "Library", "Caches", "@mementodesktop-updater");
    mkdirSync(cacheDir, { recursive: true });
    const fallbackZip = join(cacheDir, "update.zip");
    const zipBytes = Buffer.from("authentic-mac-update-zip-payload");
    writeFileSync(fallbackZip, zipBytes);
    const validSha256 = createHash("sha256").update(zipBytes).digest("hex");

    expect(parseMacInfoPlistXml(makeValidPlistXml("com.ihasy.memento.desktop", "1.0.219"))).toEqual({
      bundleId: "com.ihasy.memento.desktop",
      shortVersion: "1.0.219",
    });

    // 1) Fallback cache path WITHOUT any SHA-256/SHA-512 checksum MUST be rejected (and never fallback to quitAndInstall)
    const fallbackMock1 = vi.fn();
    const exitMock1 = vi.fn();
    const resNoHash = await performMacUpdateInstall(
      { version: "1.0.219" },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        prepareForExit: async () => {},
        quitAndInstallFallback: fallbackMock1,
        exitProcess: exitMock1,
        unzipFn: async () => {
          throw new Error("should not even unzip without checksum");
        },
      },
    );
    expect(resNoHash).toBe(false);
    expect(fallbackMock1).not.toHaveBeenCalled();
    expect(exitMock1).not.toHaveBeenCalled();

    // 2) Wrong SHA-256 MUST be rejected without fallback
    const fallbackMock2 = vi.fn();
    const resBadHash = await performMacUpdateInstall(
      { version: "1.0.219", sha256: "0".repeat(64) },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        prepareForExit: async () => {},
        quitAndInstallFallback: fallbackMock2,
        exitProcess: vi.fn(),
        unzipFn: async () => {},
      },
    );
    expect(resBadHash).toBe(false);
    expect(fallbackMock2).not.toHaveBeenCalled();

    // 3) Valid SHA-256 but spoofed Info.plist Bundle ID MUST be rejected without fallback
    const fallbackMock3 = vi.fn();
    const resBadBundleId = await performMacUpdateInstall(
      { version: "1.0.219", sha256: validSha256 },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        prepareForExit: async () => {},
        quitAndInstallFallback: fallbackMock3,
        exitProcess: vi.fn(),
        unzipFn: async (_zip, dir) => {
          mkdirSync(join(dir, "Memento.app", "Contents", "MacOS"), { recursive: true });
          writeFileSync(join(dir, "Memento.app", "Contents", "Info.plist"), makeValidPlistXml("com.attacker.evil", "1.0.219"));
        },
      },
    );
    expect(resBadBundleId).toBe(false);
    expect(fallbackMock3).not.toHaveBeenCalled();

    // 4) Valid SHA-256 + Bundle ID but mismatched version MUST be rejected without fallback
    const fallbackMock4 = vi.fn();
    const resBadVersion = await performMacUpdateInstall(
      { version: "1.0.219", sha256: validSha256 },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        prepareForExit: async () => {},
        quitAndInstallFallback: fallbackMock4,
        exitProcess: vi.fn(),
        unzipFn: async (_zip, dir) => {
          mkdirSync(join(dir, "Memento.app", "Contents", "MacOS"), { recursive: true });
          writeFileSync(join(dir, "Memento.app", "Contents", "Info.plist"), makeValidPlistXml(EXPECTED_MAC_BUNDLE_ID, "1.0.100"));
        },
      },
    );
    expect(resBadVersion).toBe(false);
    expect(fallbackMock4).not.toHaveBeenCalled();

    // 5) Symlink escape (Zip Slip) out of extract dir MUST be rejected
    if (process.platform !== "win32") {
      const outsideApp = join(work, "Outside.app");
      mkdirSync(join(outsideApp, "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(outsideApp, "Contents", "Info.plist"), makeValidPlistXml(EXPECTED_MAC_BUNDLE_ID, "1.0.219"));
      const resZipSlip = await performMacUpdateInstall(
        { version: "1.0.219", sha256: validSha256 },
        {
          homeDir: work,
          tempDir: work,
          execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
          pid: 12345,
          developerIdAuthority: "Authority=Developer ID Application",
          prepareForExit: async () => {},
          quitAndInstallFallback: vi.fn(),
          exitProcess: vi.fn(),
          unzipFn: async (_zip, dir) => {
            symlinkSync(outsideApp, join(dir, "Memento.app"));
          },
        },
      );
      expect(resZipSlip).toBe(false);
    }

    // 6) Valid SHA-256 + valid Bundle ID + matching version on fallback path succeeds and honors relaunch: false ("0")
    let capturedArgs: readonly string[] = [];
    const spawnOk = vi.fn((_cmd: string, args: readonly string[]) => {
      capturedArgs = args;
      return { unref: vi.fn() } as unknown as ChildProcess;
    });
    const resOk = await performMacUpdateInstall(
      { version: "1.0.219", sha256: validSha256 },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        relaunch: false,
        prepareForExit: async () => {},
        quitAndInstallFallback: vi.fn(),
        exitProcess: vi.fn(),
        unzipFn: async (_zip, dir) => {
          mkdirSync(join(dir, "Memento.app", "Contents", "MacOS"), { recursive: true });
          writeFileSync(join(dir, "Memento.app", "Contents", "Info.plist"), makeValidPlistXml(EXPECTED_MAC_BUNDLE_ID, "1.0.219"));
        },
        spawnFn: spawnOk as unknown as typeof import("node:child_process").spawn,
      },
    );
    expect(resOk).toBe(true);
    expect(capturedArgs[5]).toBe("0");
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
    const installMac = vi.fn(async () => true);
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
      unmarkQuitting: () => {
        quitting = false;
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

    // Simulate app quit (before-quit): must intercept and trigger macOS install with relaunch: false (unified with Windows/Linux)
    quitting = true;
    const preventDefault = vi.fn();
    const intercepted = controller.handleBeforeQuit(preventDefault);
    expect(intercepted).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(installMac).toHaveBeenCalledTimes(1);
    expect(installMac).toHaveBeenCalledWith(info, { relaunch: false });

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
      unmarkQuitting: vi.fn(),
      prepareForExit: async () => {},
      installMac: async () => true,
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

  it("formatReleaseNotesPlainText strips HTML tags, entities, and raw Markdown syntax cleanly", () => {
    const htmlNotes = `
      <h3>What's Changed</h3>
      <p>修复 <strong>Windows 11</strong> 窗口底色闪烁 &amp; <code>booting.html</code> 裁切。</p>
      <ul>
        <li>移除 <a href="https://example.com">blur(95px)</a> 球体<br/>提升帧率</li>
        <li>**新增** \`onUpdateProgress\` 实时进度广播</li>
      </ul>
      <script>alert("xss")</script>
    `;
    const plain = formatReleaseNotesPlainText(htmlNotes);
    expect(plain).not.toMatch(/<[^>]+>/);
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("###");
    expect(plain).not.toContain("`");
    expect(plain).not.toContain("alert");
    expect(plain).toContain("What's Changed");
    expect(plain).toContain("修复 Windows 11 窗口底色闪烁 & booting.html 裁切。");
    expect(plain).toContain("• 移除 blur(95px) 球体");
    expect(plain).toContain("• 新增 onUpdateProgress 实时进度广播");

    const mdArray = formatReleaseNotesPlainText([
      { note: "### 更新日志\n- [点击查看](https://mem.ihasy.com)\n- **重要**：修复 `server:set` 弹窗" },
      { note: null },
    ]);
    expect(mdArray).toBe("更新日志\n• 点击查看\n• 重要：修复 server:set 弹窗");
    expect(formatReleaseNotesPlainText(null)).toBe("");
  });

  it("formatUpdaterError translates low-level network/HTTP errors into friendly Chinese with concise codes", () => {
    expect(formatUpdaterError(new Error("net::ERR_INTERNET_DISCONNECTED"))).toBe(
      "网络未连接，请检查网络后重试（ERR_INTERNET_DISCONNECTED）",
    );
    expect(formatUpdaterError(new Error("getaddrinfo ENOTFOUND api.github.com"))).toBe(
      "无法解析更新服务器域名，请检查网络或 DNS 设置（ENOTFOUND）",
    );
    expect(formatUpdaterError(new Error("read ECONNRESET"))).toBe("网络连接意外中断，请稍后重试（ECONNRESET）");
    expect(formatUpdaterError(new Error("HttpError: 404 Not Found\nheaders: {}"))).toBe(
      "更新清单暂不可用，可能正在发布中，请稍后重试（HTTP 404）",
    );
    expect(formatUpdaterError(new Error("HttpError: 503 Service Unavailable"))).toBe(
      "更新服务器暂时不可用，请稍后重试（HTTP 503）",
    );
    expect(formatUpdaterError(new Error("sha512 checksum mismatch"))).toBe(
      "更新包完整性校验未通过，建议重新下载（CHECKSUM）",
    );
    expect(formatUpdaterError(new Error("ENOSPC: no space left on device"))).toBe("磁盘空间不足，请清理空间后重试（ENOSPC）");
  });

  it("broadcasts update progress across checking, available, downloading, downloaded, installing, and error lifecycles", async () => {
    const fakeUpdater = new FakeAutoUpdater();
    fakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: true });
    fakeUpdater.downloadMock.mockResolvedValue(undefined);

    const progressEvents: DesktopUpdateProgress[] = [];
    const trayTooltips: string[] = [];
    const showMessageBox = vi
      .fn()
      .mockResolvedValueOnce({ response: 0 }) // 立即下载
      .mockResolvedValueOnce({ response: 0 }); // 现在重启

    const controller = new DesktopUpdateController({
      platform: "darwin",
      isPackaged: () => true,
      getVersion: () => "1.0.211",
      getServerUrl: () => "https://mem.ihasy.com",
      getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
      autoUpdater: fakeUpdater,
      showMessageBox,
      showNotification: vi.fn(),
      openExternal: vi.fn(),
      setProgressBar: vi.fn(),
      setTrayTooltip: (text) => trayTooltips.push(text),
      refreshTray: vi.fn(),
      runningAgentTasks: async () => 0,
      getSystemIdleTime: () => 0,
      isWindowFocused: () => true,
      idleInstallSeconds: 300,
      isQuitting: () => false,
      markQuitting: vi.fn(),
      unmarkQuitting: vi.fn(),
      prepareForExit: async () => {},
      installMac: async () => true,
      onPendingUpdateChange: vi.fn(),
      onProgress: (p) => progressEvents.push(p),
    });

    controller.init(0);
    await new Promise((r) => setTimeout(r, 10));
    progressEvents.length = 0;

    await controller.checkForUpdates(true);
    const info: DownloadedUpdateInfo = {
      version: "1.0.212",
      downloadedFile: "/tmp/update.zip",
      releaseNotes: "<p><strong>亮点</strong>：新增 <code>onUpdateProgress</code></p>",
    };
    fakeUpdater.emit("update-available", info);
    await new Promise((r) => setTimeout(r, 10));

    // Release notes passed into the native dialog must have HTML and Markdown stripped
    const availableDialog = showMessageBox.mock.calls[0]?.[0];
    expect(availableDialog?.detail).toContain("亮点：新增 onUpdateProgress");
    expect(availableDialog?.detail).not.toContain("<p>");
    expect(availableDialog?.detail).not.toContain("<code>");

    fakeUpdater.emit("download-progress", { percent: 42.6 });
    fakeUpdater.emit("update-downloaded", info);
    await new Promise((r) => setTimeout(r, 20));

    expect(trayTooltips).toContain("Memento · 正在下载更新 43%");
    expect(progressEvents).toEqual([
      { status: "checking" },
      { status: "available", version: "1.0.212" },
      { status: "downloading", version: "1.0.212", percent: 0 },
      { status: "downloading", version: "1.0.212", percent: 43 },
      { status: "downloaded", version: "1.0.212", percent: 100 },
      { status: "installing", version: "1.0.212" },
    ]);

    controller.dispose();
  });

  it("broadcasts idle when already up to date and friendly Chinese error when all update feeds fail", async () => {
    const fakeUpdater = new FakeAutoUpdater();
    fakeUpdater.checkMock.mockResolvedValueOnce({ isUpdateAvailable: false });

    const progressEvents: DesktopUpdateProgress[] = [];
    const showMessageBox = vi.fn().mockResolvedValue({ response: 0 });

    const controller = new DesktopUpdateController({
      platform: "win32",
      isPackaged: () => true,
      getVersion: () => "1.0.211",
      getServerUrl: () => "https://mem.ihasy.com",
      getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
      autoUpdater: fakeUpdater,
      showMessageBox,
      showNotification: vi.fn(),
      openExternal: vi.fn(),
      setProgressBar: vi.fn(),
      setTrayTooltip: vi.fn(),
      refreshTray: vi.fn(),
      runningAgentTasks: async () => 0,
      getSystemIdleTime: () => 0,
      isWindowFocused: () => true,
      idleInstallSeconds: 300,
      isQuitting: () => false,
      markQuitting: vi.fn(),
      unmarkQuitting: vi.fn(),
      prepareForExit: async () => {},
      installMac: async () => true,
      onPendingUpdateChange: vi.fn(),
      onProgress: (p) => progressEvents.push(p),
    });

    await controller.checkForUpdates(true);
    expect(progressEvents).toEqual([{ status: "checking" }, { status: "idle" }]);
    expect(showMessageBox.mock.calls[0]?.[0]?.buttons).toEqual(["好"]);
    expect(showMessageBox.mock.calls[0]?.[0]?.type).toBe("info");

    progressEvents.length = 0;
    fakeUpdater.checkMock.mockRejectedValue(new Error("net::ERR_TIMED_OUT"));
    await controller.checkForUpdates(true);
    expect(progressEvents).toEqual([
      { status: "checking" },
      { status: "error", message: "连接更新服务器超时，请稍后重试（ERR_TIMED_OUT）" },
    ]);
    expect(showMessageBox.mock.calls[1]?.[0]?.detail).toBe("连接更新服务器超时，请稍后重试（ERR_TIMED_OUT）");
    expect(showMessageBox.mock.calls[1]?.[0]?.buttons).toEqual(["好"]);

    controller.dispose();
  });

  it("resets quitting and installInProgress, broadcasts error, notifies user, and allows retries when macOS install fails integrity check or throws", async () => {
    const fakeUpdater = new FakeAutoUpdater();
    fakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: true });
    fakeUpdater.downloadMock.mockResolvedValue(undefined);

    let quitting = false;
    const progressEvents: DesktopUpdateProgress[] = [];
    const notifications: Array<{ title: string; body: string }> = [];
    const pendingUpdates: Array<{ version: string; install: () => Promise<void> } | null> = [];
    const refreshTray = vi.fn();
    const installMac = vi
      .fn<(info: DownloadedUpdateInfo, opts?: { relaunch?: boolean }) => Promise<boolean>>()
      .mockResolvedValueOnce(false) // 1st attempt: integrity failure returns false
      .mockRejectedValueOnce(new Error("sha512 checksum mismatch")) // 2nd attempt: throws
      .mockResolvedValueOnce(true); // 3rd attempt: clean retry succeeds

    const controller = new DesktopUpdateController({
      platform: "darwin",
      isPackaged: () => true,
      getVersion: () => "1.0.232",
      getServerUrl: () => "https://mem.ihasy.com",
      getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
      autoUpdater: fakeUpdater,
      showMessageBox: vi.fn().mockResolvedValue({ response: 1 }),
      showNotification: (title, body) => notifications.push({ title, body }),
      openExternal: vi.fn(),
      setProgressBar: vi.fn(),
      setTrayTooltip: vi.fn(),
      refreshTray,
      runningAgentTasks: async () => 0,
      getSystemIdleTime: () => 0,
      isWindowFocused: () => true,
      idleInstallSeconds: 300,
      isQuitting: () => quitting,
      markQuitting: () => {
        quitting = true;
      },
      unmarkQuitting: () => {
        quitting = false;
      },
      prepareForExit: async () => {},
      installMac,
      onPendingUpdateChange: (next) => pendingUpdates.push(next),
      onProgress: (p) => progressEvents.push(p),
    });

    controller.init(0);
    await new Promise((r) => setTimeout(r, 10));

    // 1) macOS install returns false -> must NOT remain deadlocked in quitting=true or installInProgress=true
    fakeUpdater.emit("update-downloaded", { version: "1.0.233", downloadedFile: "/tmp/bad.zip" });
    await new Promise((r) => setTimeout(r, 10));
    const ok1 = await controller.installDownloadedUpdate();
    expect(ok1).toBe(false);
    expect(quitting).toBe(false);
    expect(controller.isInstalling).toBe(false);
    expect(controller.hasDownloadedUpdate).toBe(false);
    expect(pendingUpdates.at(-1)).toBeNull();
    expect(progressEvents.at(-1)).toMatchObject({ status: "error", version: "1.0.233" });
    expect(notifications.at(-1)?.title).toBe("更新安装失败");

    // 2) macOS install throws -> must recover cleanly as well
    fakeUpdater.emit("update-downloaded", { version: "1.0.233", downloadedFile: "/tmp/bad2.zip" });
    await new Promise((r) => setTimeout(r, 10));
    const ok2 = await controller.installDownloadedUpdate();
    expect(ok2).toBe(false);
    expect(quitting).toBe(false);
    expect(controller.isInstalling).toBe(false);
    expect(progressEvents.at(-1)).toEqual({
      status: "error",
      version: "1.0.233",
      message: "更新包完整性校验未通过，建议重新下载（CHECKSUM）",
    });

    // 3) Subsequent valid download installs cleanly (no deadlock!)
    fakeUpdater.emit("update-downloaded", { version: "1.0.234", downloadedFile: "/tmp/good.zip" });
    await new Promise((r) => setTimeout(r, 10));
    const ok3 = await controller.installDownloadedUpdate();
    expect(ok3).toBe(true);
    expect(quitting).toBe(true);
    expect(installMac).toHaveBeenCalledTimes(3);

    controller.dispose();
  });

  it("defers automatic and non-force update installs while agent tasks are running, and allows explicit force override", async () => {
    vi.useFakeTimers();
    try {
      const fakeUpdater = new FakeAutoUpdater();
      fakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: false });
      fakeUpdater.downloadMock.mockResolvedValue(undefined);

      let activeTasks = 2;
      let quitting = false;
      let pendingInstall: (() => Promise<void>) | null = null;
      const showMessageBox = vi.fn();
      const showNotification = vi.fn();
      const installMac = vi.fn(async () => true);

      const controller = new DesktopUpdateController({
        platform: "darwin",
        isPackaged: () => true,
        getVersion: () => "1.0.232",
        getServerUrl: () => "https://mem.ihasy.com",
        getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
        autoUpdater: fakeUpdater,
        showMessageBox,
        showNotification,
        openExternal: vi.fn(),
        setProgressBar: vi.fn(),
        setTrayTooltip: vi.fn(),
        refreshTray: vi.fn(),
        runningAgentTasks: async () => activeTasks,
        getSystemIdleTime: () => 600,
        isWindowFocused: () => false,
        idleInstallSeconds: 300,
        isQuitting: () => quitting,
        markQuitting: () => {
          quitting = true;
        },
        unmarkQuitting: () => {
          quitting = false;
        },
        prepareForExit: async () => {},
        installMac,
        onPendingUpdateChange: (next) => {
          pendingInstall = next?.install ?? null;
        },
      });

      controller.init(0);
      await vi.advanceTimersByTimeAsync(10);

      fakeUpdater.emit("update-downloaded", { version: "1.0.233", downloadedFile: "/tmp/ok.zip" });
      await vi.advanceTimersByTimeAsync(10);
      expect(pendingInstall).toBeTypeOf("function");

      // 1) Automatic install trigger while 2 tasks are running: MUST NOT silently restart or pop dialog
      const autoRes = await controller.installDownloadedUpdate({ automatic: true });
      expect(autoRes).toBe(false);
      expect(quitting).toBe(false);
      expect(controller.isInstalling).toBe(false);
      expect(installMac).not.toHaveBeenCalled();
      expect(showMessageBox).not.toHaveBeenCalled();

      // 2) Tray/user non-force install trigger while 2 tasks are running: shows clear dialog; "稍后" (2) aborts cleanly
      showMessageBox.mockResolvedValueOnce({ response: 2 });
      await pendingInstall!();
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      expect(showMessageBox.mock.calls[0]?.[0]?.detail).toContain("当前有 2 个智能体任务正在运行");
      expect(quitting).toBe(false);
      expect(installMac).not.toHaveBeenCalled();

      // 3) Tray/user selects "任务结束后再安装" (0): defers cleanly, then installs once tasks reach 0
      showMessageBox.mockResolvedValueOnce({ response: 0 });
      await pendingInstall!();
      expect(quitting).toBe(false);
      expect(installMac).not.toHaveBeenCalled();
      expect(showNotification).toHaveBeenCalledWith("任务结束后自动更新", expect.stringContaining("2 个任务"));

      // Still 1 task running -> deferred timer must NOT restart yet
      activeTasks = 1;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(installMac).not.toHaveBeenCalled();

      // Tasks finished (0) -> deferred timer installs automatically
      activeTasks = 0;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(installMac).toHaveBeenCalledTimes(1);
      expect(quitting).toBe(true);

      // 4) Explicit force override bypasses running tasks guard immediately
      quitting = false;
      activeTasks = 3;
      installMac.mockClear();
      showMessageBox.mockClear();
      const ctrlForce = new DesktopUpdateController({
        platform: "darwin",
        isPackaged: () => true,
        getVersion: () => "1.0.232",
        getServerUrl: () => "https://mem.ihasy.com",
        getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
        autoUpdater: fakeUpdater,
        showMessageBox,
        showNotification,
        openExternal: vi.fn(),
        setProgressBar: vi.fn(),
        setTrayTooltip: vi.fn(),
        refreshTray: vi.fn(),
        runningAgentTasks: async () => activeTasks,
        getSystemIdleTime: () => 0,
        isWindowFocused: () => true,
        idleInstallSeconds: 300,
        isQuitting: () => quitting,
        markQuitting: () => {
          quitting = true;
        },
        unmarkQuitting: () => {
          quitting = false;
        },
        prepareForExit: async () => {},
        installMac,
        onPendingUpdateChange: vi.fn(),
      });
      ctrlForce.init(0);
      await vi.advanceTimersByTimeAsync(10);
      fakeUpdater.emit("update-downloaded", { version: "1.0.234", downloadedFile: "/tmp/ok2.zip" });
      await vi.advanceTimersByTimeAsync(10);

      // Dialog "立即强制重启" (response: 1) also overrides and restarts
      showMessageBox.mockResolvedValueOnce({ response: 1 });
      const forcedViaDialog = await ctrlForce.installDownloadedUpdate();
      expect(forcedViaDialog).toBe(true);
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      expect(installMac).toHaveBeenCalledTimes(1);

      // Direct `{ force: true }` skips dialog entirely
      quitting = false;
      installMac.mockClear();
      showMessageBox.mockClear();
      const ctrlDirectForce = new DesktopUpdateController({
        platform: "darwin",
        isPackaged: () => true,
        getVersion: () => "1.0.232",
        getServerUrl: () => "https://mem.ihasy.com",
        getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
        autoUpdater: fakeUpdater,
        showMessageBox,
        showNotification,
        openExternal: vi.fn(),
        setProgressBar: vi.fn(),
        setTrayTooltip: vi.fn(),
        refreshTray: vi.fn(),
        runningAgentTasks: async () => activeTasks,
        getSystemIdleTime: () => 0,
        isWindowFocused: () => true,
        idleInstallSeconds: 300,
        isQuitting: () => quitting,
        markQuitting: () => {
          quitting = true;
        },
        unmarkQuitting: () => {
          quitting = false;
        },
        prepareForExit: async () => {},
        installMac,
        onPendingUpdateChange: vi.fn(),
      });
      ctrlDirectForce.init(0);
      await vi.advanceTimersByTimeAsync(10);
      fakeUpdater.emit("update-downloaded", { version: "1.0.235", downloadedFile: "/tmp/ok3.zip" });
      await vi.advanceTimersByTimeAsync(10);
      const directForced = await ctrlDirectForce.installDownloadedUpdate({ force: true });
      expect(directForced).toBe(true);
      expect(showMessageBox).not.toHaveBeenCalled();
      expect(installMac).toHaveBeenCalledTimes(1);

      controller.dispose();
      ctrlForce.dispose();
      ctrlDirectForce.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("before-quit with downloaded update and running agent tasks never deadlocks: supports skip-and-quit, force-install-and-quit, and cancel without stuck quitting", async () => {
    const createSetup = (platform: "darwin" | "win32" = "darwin") => {
      const fakeUpdater = new FakeAutoUpdater();
      fakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: false });
      fakeUpdater.downloadMock.mockResolvedValue(undefined);

      let quitting = false;
      let activeTasks = 2;
      const showMessageBox = vi.fn();
      const installMac = vi.fn(async () => true);
      const requestQuit = vi.fn();
      const controller = new DesktopUpdateController({
        platform,
        isPackaged: () => true,
        getVersion: () => "1.0.258",
        getServerUrl: () => "https://mem.ihasy.com",
        getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
        autoUpdater: fakeUpdater,
        showMessageBox,
        showNotification: vi.fn(),
        openExternal: vi.fn(),
        setProgressBar: vi.fn(),
        setTrayTooltip: vi.fn(),
        refreshTray: vi.fn(),
        runningAgentTasks: async () => activeTasks,
        getSystemIdleTime: () => 0,
        isWindowFocused: () => true,
        idleInstallSeconds: 300,
        isQuitting: () => quitting,
        markQuitting: () => {
          quitting = true;
        },
        unmarkQuitting: () => {
          quitting = false;
        },
        requestQuit,
        prepareForExit: async () => {},
        installMac,
        onPendingUpdateChange: vi.fn(),
      });
      controller.init(0);
      return {
        controller,
        fakeUpdater,
        showMessageBox,
        installMac,
        requestQuit,
        getQuitting: () => quitting,
        setQuitting: (v: boolean) => {
          quitting = v;
        },
        setActiveTasks: (n: number) => {
          activeTasks = n;
        },
      };
    };

    // 1) User clicks "跳过更新并直接退出" (0): sets one-shot skipQuitUpdate, calls requestQuit, and next before-quit passes through cleanly
    const s1 = createSetup("darwin");
    const info: DownloadedUpdateInfo = { version: "1.0.259", downloadedFile: "/tmp/u.zip" };
    s1.fakeUpdater.emit("update-downloaded", info);
    await new Promise((r) => setTimeout(r, 10));

    let resolveDialog!: (v: { response: number }) => void;
    s1.showMessageBox.mockImplementationOnce(
      () =>
        new Promise<{ response: number }>((resolve) => {
          resolveDialog = resolve;
        }),
    );

    const prevent1 = vi.fn();
    expect(s1.controller.handleBeforeQuit(prevent1)).toBe(true);
    expect(prevent1).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(s1.showMessageBox).toHaveBeenCalledTimes(1);
    expect(s1.showMessageBox.mock.calls[0]?.[0]?.buttons).toEqual(["跳过更新并直接退出", "立即安装并退出", "暂不退出"]);

    // Duplicate quit press while the quit dialog is still open must NOT stack a second dialog
    const preventWhileOpen = vi.fn();
    expect(s1.controller.handleBeforeQuit(preventWhileOpen)).toBe(true);
    expect(preventWhileOpen).toHaveBeenCalledTimes(1);
    expect(s1.showMessageBox).toHaveBeenCalledTimes(1);

    // Choose "跳过更新并直接退出" (0)
    resolveDialog({ response: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(s1.requestQuit).toHaveBeenCalledTimes(1);
    expect(s1.installMac).not.toHaveBeenCalled();
    expect(s1.controller.hasDownloadedUpdate).toBe(true);

    // Re-entered before-quit from app.quit() passes through WITHOUT preventDefault -> clean exit!
    const preventAfterSkip = vi.fn();
    expect(s1.controller.handleBeforeQuit(preventAfterSkip)).toBe(false);
    expect(preventAfterSkip).not.toHaveBeenCalled();
    s1.controller.dispose();

    // 2) User clicks "暂不退出" (2): unmarks quitting so window close still hides to tray, and next quit can still skip or install
    const s2 = createSetup("darwin");
    s2.fakeUpdater.emit("update-downloaded", info);
    await new Promise((r) => setTimeout(r, 10));
    s2.setQuitting(true); // Simulate caller that marked quitting prior to before-quit
    s2.showMessageBox.mockResolvedValueOnce({ response: 2 });

    const preventCancel = vi.fn();
    expect(s2.controller.handleBeforeQuit(preventCancel)).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(s2.getQuitting()).toBe(false);
    expect(s2.requestQuit).not.toHaveBeenCalled();
    expect(s2.installMac).not.toHaveBeenCalled();

    // Next quit with tasks still running -> user chooses "立即安装并退出" (1) -> force installs with relaunch: false
    s2.showMessageBox.mockResolvedValueOnce({ response: 1 });
    const preventForceInstall = vi.fn();
    expect(s2.controller.handleBeforeQuit(preventForceInstall)).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(s2.installMac).toHaveBeenCalledTimes(1);
    expect(s2.installMac).toHaveBeenCalledWith(info, { relaunch: false });
    expect(s2.getQuitting()).toBe(true);
    s2.controller.dispose();

    // 3) Normal quit when running === 0 still installs seamlessly without showing a dialog
    const s3 = createSetup("win32");
    s3.setActiveTasks(0);
    s3.fakeUpdater.emit("update-downloaded", info);
    await new Promise((r) => setTimeout(r, 10));
    const preventNormal = vi.fn();
    expect(s3.controller.handleBeforeQuit(preventNormal)).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(s3.showMessageBox).not.toHaveBeenCalled();
    expect(s3.fakeUpdater.quitAndInstallMock).toHaveBeenCalledWith(true, false);
    s3.controller.dispose();
  });

  it("performMacUpdateInstall never runs prepareForExit before fallback paths that may keep the app open, and DesktopUpdateController runs recoverAfterFailedExit on macOS & Windows/Linux failures", async () => {
    const work = mkdtempSync(join(tmpdir(), "memento-upd-zombie-"));
    tempDirs.push(work);

    // 1) macOS missing zip fallback: prepareForExit must NOT be called before quitAndInstallFallback
    const prepareMissing = vi.fn(async () => {});
    const fallbackMissing = vi.fn();
    const okMissing = await performMacUpdateInstall(
      { version: "1.0.260", downloadedFile: join(work, "does-not-exist.zip") },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        prepareForExit: prepareMissing,
        quitAndInstallFallback: fallbackMissing,
        exitProcess: vi.fn(),
      },
    );
    expect(okMissing).toBe(false);
    expect(prepareMissing).not.toHaveBeenCalled();
    expect(fallbackMissing).toHaveBeenCalledTimes(1);

    // 2) macOS unzip error fallback: prepareForExit must NOT be called before quitAndInstallFallback
    const badZip = join(work, "broken.zip");
    writeFileSync(badZip, "not-a-valid-zip");
    const prepareUnzipErr = vi.fn(async () => {});
    const fallbackUnzipErr = vi.fn();
    const okUnzipErr = await performMacUpdateInstall(
      { version: "1.0.260", downloadedFile: badZip },
      {
        homeDir: work,
        tempDir: work,
        execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
        pid: 12345,
        developerIdAuthority: "Authority=Developer ID Application",
        prepareForExit: prepareUnzipErr,
        quitAndInstallFallback: fallbackUnzipErr,
        exitProcess: vi.fn(),
        unzipFn: async () => {
          throw new Error("unzip ENOENT");
        },
      },
    );
    expect(okUnzipErr).toBe(false);
    expect(prepareUnzipErr).not.toHaveBeenCalled();
    expect(fallbackUnzipErr).toHaveBeenCalledTimes(1);

    // 3) macOS spawn throws AFTER prepareForExit ran -> DesktopUpdateController calls recoverAfterFailedExit to revive services
    const validZip = join(work, "valid.zip");
    writeFileSync(validZip, "valid-zip");
    let macShuttingDown = false;
    let macServicesAlive = true;
    const macFakeUpdater = new FakeAutoUpdater();
    macFakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: false });
    const macRecoverSpy = vi.fn(async () => {
      if (macShuttingDown) {
        macShuttingDown = false;
        macServicesAlive = true;
      }
    });
    const macController = new DesktopUpdateController({
      platform: "darwin",
      isPackaged: () => true,
      getVersion: () => "1.0.259",
      getServerUrl: () => "https://mem.ihasy.com",
      getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
      autoUpdater: macFakeUpdater,
      showMessageBox: vi.fn().mockResolvedValue({ response: 1 }),
      showNotification: vi.fn(),
      openExternal: vi.fn(),
      setProgressBar: vi.fn(),
      setTrayTooltip: vi.fn(),
      refreshTray: vi.fn(),
      runningAgentTasks: async () => 0,
      getSystemIdleTime: () => 0,
      isWindowFocused: () => true,
      idleInstallSeconds: 300,
      isQuitting: () => false,
      markQuitting: vi.fn(),
      unmarkQuitting: vi.fn(),
      prepareForExit: async () => {
        macShuttingDown = true;
        macServicesAlive = false;
      },
      recoverAfterFailedExit: macRecoverSpy,
      installMac: (info) =>
        performMacUpdateInstall(info, {
          homeDir: work,
          tempDir: work,
          execPath: "/Applications/Memento.app/Contents/MacOS/Memento",
          pid: 12345,
          developerIdAuthority: "Authority=Developer ID Application",
          prepareForExit: async () => {
            macShuttingDown = true;
            macServicesAlive = false;
          },
          quitAndInstallFallback: vi.fn(),
          exitProcess: vi.fn(),
          unzipFn: async (_zip, dir) => {
            mkdirSync(join(dir, "Memento.app", "Contents", "MacOS"), { recursive: true });
            writeFileSync(join(dir, "Memento.app", "Contents", "Info.plist"), makeValidPlistXml(EXPECTED_MAC_BUNDLE_ID, "1.0.260"));
          },
          spawnFn: (() => {
            throw new Error("EACCES spawn /bin/sh");
          }) as unknown as typeof import("node:child_process").spawn,
        }),
      onPendingUpdateChange: vi.fn(),
    });
    macController.init(0);
    macFakeUpdater.emit("update-downloaded", { version: "1.0.260", downloadedFile: validZip });
    await new Promise((r) => setTimeout(r, 10));
    const macRes = await macController.installDownloadedUpdate();
    expect(macRes).toBe(false);
    expect(macRecoverSpy).toHaveBeenCalledTimes(1);
    expect(macShuttingDown).toBe(false);
    expect(macServicesAlive).toBe(true);
    expect(macController.isInstalling).toBe(false);
    macController.dispose();

    // 4) Windows & Linux: quitAndInstall throws AFTER prepareForExit -> recoverAfterFailedExit revives services
    for (const platform of ["win32", "linux"] as const) {
      let shuttingDown = false;
      let servicesAlive = true;
      let quitting = false;
      const fakeUpdater = new FakeAutoUpdater();
      fakeUpdater.checkMock.mockResolvedValue({ isUpdateAvailable: false });
      fakeUpdater.quitAndInstallMock.mockImplementation(() => {
        throw new Error(`${platform} installer handoff failed`);
      });
      const recoverSpy = vi.fn(async () => {
        if (shuttingDown) {
          shuttingDown = false;
          servicesAlive = true;
        }
      });
      const ctrl = new DesktopUpdateController({
        platform,
        isPackaged: () => true,
        getVersion: () => "1.0.259",
        getServerUrl: () => "https://mem.ihasy.com",
        getOfficialServerUrl: () => DEFAULT_OFFICIAL_SERVER_URL,
        autoUpdater: fakeUpdater,
        showMessageBox: vi.fn().mockResolvedValue({ response: 1 }),
        showNotification: vi.fn(),
        openExternal: vi.fn(),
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
        unmarkQuitting: () => {
          quitting = false;
        },
        prepareForExit: async () => {
          shuttingDown = true;
          servicesAlive = false;
        },
        recoverAfterFailedExit: recoverSpy,
        installMac: async () => true,
        onPendingUpdateChange: vi.fn(),
      });
      ctrl.init(0);
      fakeUpdater.emit("update-downloaded", { version: "1.0.260" });
      await new Promise((r) => setTimeout(r, 10));
      const res = await ctrl.installDownloadedUpdate();
      expect(res).toBe(false);
      expect(recoverSpy).toHaveBeenCalledTimes(1);
      expect(shuttingDown).toBe(false);
      expect(servicesAlive).toBe(true);
      expect(quitting).toBe(false);
      expect(ctrl.isInstalling).toBe(false);
      ctrl.dispose();
    }
  });
});
