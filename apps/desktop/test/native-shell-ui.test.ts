import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");

describe("desktop native shell UI polish contracts", () => {
  it("booting.html and offline.html use vertical safe scroll, zero blur orbs, accessible dark accent, and 10px buttons", () => {
    for (const file of ["static/booting.html", "static/offline.html"]) {
      const html = readFileSync(join(root, file), "utf8");
      const bodyMatch = html.match(/body\s*\{([^}]*)\}/);
      expect(bodyMatch?.[1]).toBeTruthy();
      expect(bodyMatch?.[1]).not.toContain("overflow: hidden;");
      expect(bodyMatch?.[1]).toContain("overflow-y: auto;");
      expect(bodyMatch?.[1]).toContain("min-height: 100vh;");
      expect(bodyMatch?.[1]).toContain("padding: 20px;");
      expect(html).not.toContain("filter: blur(95px)");
      expect(html).not.toContain('class="ambient"');
      expect(html).toContain("max-height: 140px;");
      expect(html).toContain("--accent: #a78bfa;");
      expect(html).toContain("border-radius: 10px;");
      expect(html).toContain("HarmonyOS Sans SC");
      expect(html).toContain("MiSans");
      expect(html).toContain("Source Han Sans SC");
      expect(html).toContain("memento:open-server-switch");
    }

    const bootingHtml = readFileSync(join(root, "static/booting.html"), "utf8");
    expect(bootingHtml).toContain('id="error-icon"');
    expect(bootingHtml).not.toContain(".spinner.stopped");
    expect(bootingHtml).toContain("bootUseCloud(nextUrl)");
    expect(bootingHtml).toContain("正在重试…");
    expect(bootingHtml).toContain("切换服务器");

    const offlineHtml = readFileSync(join(root, "static/offline.html"), "utf8");
    expect(offlineHtml).toContain("正在重连…");
  });

  it("main.ts defers show until ready-to-show with 1200ms fallback, avoids Win11 transparent backdrop, and aligns native chrome", () => {
    const mainTs = readFileSync(join(root, "src/main.ts"), "utf8");

    // Ready-to-show + 1200ms fallback & theme persistence before window creation
    expect(mainTs).toContain("show: false,");
    expect(mainTs).toContain('once("ready-to-show"');
    expect(mainTs).toContain("SHOW_WINDOW_FALLBACK_MS = 1_200");
    expect(mainTs).toContain("loadDesktopPrefs(");
    expect(mainTs).toContain("saveDesktopPrefs(");

    // No transparent "#00000000" window backgroundColor (titleBarOverlay may still use transparent color)
    expect(mainTs).not.toContain('setBackgroundColor("#00000000")');
    expect(mainTs).not.toContain('backgroundColor: useNativeGlass ? "#00000000"');

    // View menu deduplication & aligned labels/punctuation
    expect(mainTs).not.toContain('role: "forceReload"');
    expect(mainTs).not.toContain("认知大脑");
    expect(mainTs).not.toContain("运行看板");
    expect(mainTs).not.toContain("SnapShot");
    expect(mainTs).toContain('label: "长期记忆"');
    expect(mainTs).toContain('label: "全景总览"');
    expect(mainTs).toContain('label: "抓取当前窗口到对话（Snapshot）"');
    expect(mainTs).toContain('label: "切换运行模式 / 服务器…"');
    expect(mainTs).toContain('label: "连接手机 App（扫码直连 / 远程）…"');
    expect(mainTs).toContain('label: "呼出 / 隐藏 AI 执事"');

    // Parent-bound dialogs, context menu dedup, mobile-connect guard, and update progress broadcast
    expect(mainTs).toContain("buildContextMenuItems(");
    expect(mainTs).toContain("openMobileConnectFromTray");
    expect(mainTs).toContain("showAppMessageBox(");
    expect(mainTs).toContain('"app:update-progress"');
  });

  it("preload.ts exposes onUpdateProgress and optional custom URL on bootUseCloud", () => {
    const preloadTs = readFileSync(join(root, "src/preload.ts"), "utf8");
    expect(preloadTs).toContain('onUpdateProgress: subscribe("app:update-progress")');
    expect(preloadTs).toContain('bootUseCloud: (url?: string) => ipcRenderer.invoke("boot:use-cloud", url)');
  });
});
