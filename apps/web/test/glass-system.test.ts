import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PLATFORM_SCRIPT } from "../src/lib/platform-script";

describe("frosted glass architecture", () => {
  it("sets data-glass and data-native-glass before first paint in PLATFORM_SCRIPT", () => {
    expect(PLATFORM_SCRIPT).toContain("dr_glass");
    expect(PLATFORM_SCRIPT).toContain("data-glass");
    expect(PLATFORM_SCRIPT).toContain("data-native-glass");
    expect(PLATFORM_SCRIPT).toContain("nativeGlass");
  });

  it("unifies desktop sidebar and main pane background and keeps Ask composer crisp solid", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const css = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/globals.css"), "utf8").replace(/\r\n/g, "\n");

    // Existing macOS clients with data-native-glass="1" still render unified opaque sidebar + main pane
    expect(css).toContain('html[data-client="desktop"][data-native-glass="1"][data-glass="on"]');
    expect(css).toContain("background: var(--aurora-sidebar) !important;");
    expect(css).toContain(".memento-main-pane");
    // Ask composer card stays crisp solid (never translucent over smeared chat text)
    expect(css).toContain(".ask-footer-card {\n  background: var(--aurora-surface-solid) !important;");
    // Mobile keeps list cards blur-free while unlocking .memento-glass-chrome matching active skin surface
    expect(css).toContain('html[data-glass="on"] .memento-glass-chrome');
    expect(css).toContain("color-mix(in srgb, var(--aurora-surface-solid) 95%, transparent)");
    // User toggle off cleanly disables blur
    expect(css).toContain('html[data-glass="off"] .memento-glass-chrome');
    // Floating mobile glass tabbar reserves live bottom inset
    expect(css).toContain("html.memento-glass-tabbar .memento-scroll-main");
    expect(css).toContain("--memento-tabbar-inset");
  });

  it("disables mismatched macOS sidebar vibrancy while keeping Windows Mica and glass toggle IPC", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const desktopMain =
      fs.readFileSync(path.join(repoRoot, "apps/desktop/src/main.ts"), "utf8").replace(/\r\n/g, "\n") +
      "\n" +
      fs.readFileSync(path.join(repoRoot, "apps/desktop/src/desktop-window-chrome.ts"), "utf8").replace(/\r\n/g, "\n") +
      "\n" +
      fs.readFileSync(path.join(repoRoot, "apps/desktop/src/desktop-ipc-server.ts"), "utf8").replace(/\r\n/g, "\n");
    const desktopPreload = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/preload.ts"), "utf8").replace(/\r\n/g, "\n");
    const userMenu = fs.readFileSync(path.join(repoRoot, "apps/web/src/components/UserMenu.tsx"), "utf8").replace(/\r\n/g, "\n");

    expect(desktopMain).not.toContain('setVibrancy("sidebar")');
    expect(desktopMain).toContain("w.setVibrancy(null)");
    expect(desktopMain).toMatch(/setBackgroundMaterial\(\s*(?:glass\s*\?\s*)?"mica"/);
    expect(desktopMain).toContain('handle("app:set-glass"');
    expect(desktopPreload).toContain('setGlass:');
    expect(desktopPreload).toContain("nativeGlass");
    expect(userMenu).toContain("毛玻璃质感");
  });

  it("keeps Ask footer in solid flex flow with clean device formatting and compact mobile composer controls", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const askPage =
      fs.readFileSync(path.join(repoRoot, "apps/web/src/app/ask/page.tsx"), "utf8").replace(/\r\n/g, "\n") +
      fs.readFileSync(path.join(repoRoot, "apps/web/src/components/ask/AskConfigSummaryBar.tsx"), "utf8").replace(/\r\n/g, "\n");
    const composer = fs.readFileSync(path.join(repoRoot, "apps/web/src/components/ask/AskComposer.tsx"), "utf8").replace(/\r\n/g, "\n");

    expect(askPage).toContain('data-ask-footer="true"');
    expect(askPage).not.toContain("ask-footer-card memento-glass-chrome");
    // Strip trailing OS parenthetical before .local in Target Device Badge
    const deviceBadgeSlice = askPage.slice(askPage.indexOf("Target Device Badge"), askPage.indexOf("Associated Project Badge"));
    expect(deviceBadgeSlice.indexOf('.replace(/\\s*\\([^)]*\\)$/, "")')).toBeGreaterThan(-1);
    expect(deviceBadgeSlice.indexOf('.replace(/\\s*\\([^)]*\\)$/, "")')).toBeLessThan(
      deviceBadgeSlice.indexOf('.replace(/\\.local$/i, "")'),
    );
    expect(deviceBadgeSlice).toContain("Mac-mini");
    expect(composer).toContain("compactPlaceholderText");
    expect(composer).toContain("w-9 h-9 sm:w-[42px] sm:h-[42px]");
  });

  it("adapts 3D cognitive stage pages (/memory, /memory/persona, /skills) to --memento-tabbar-inset", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const css = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/globals.css"), "utf8").replace(/\r\n/g, "\n");
    const layout = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/client-layout.tsx"), "utf8").replace(/\r\n/g, "\n");
    const memory = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/memory/page.tsx"), "utf8").replace(/\r\n/g, "\n");
    const persona = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/memory/persona/page.tsx"), "utf8").replace(/\r\n/g, "\n");
    const skills = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/skills/page.tsx"), "utf8").replace(/\r\n/g, "\n");

    expect(css).toContain("html.memento-glass-tabbar .memento-stage-shell");
    expect(css).toContain("html.memento-glass-tabbar .memento-stage-main");
    expect(layout).toContain("memento-stage-main");
    expect(memory).toContain("memento-stage-shell");
    expect(persona).toContain("memento-stage-shell");
    expect(skills).toContain("memento-stage-shell");
  });

  it("keeps drawers and full-screen panels clear of the mobile app's floating tab bar", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const read = (f: string) => fs.readFileSync(path.join(repoRoot, "apps/web/src", f), "utf8").replace(/\r\n/g, "\n");
    // Sidebar drawer: the user card / version row sits above the tab bar
    expect(read("components/layout/Sidebar.tsx")).toContain("env(safe-area-inset-bottom, 0.625rem)) + var(--memento-tabbar-inset, 0px))");
    // History drawer: the last conversation can scroll above it
    expect(read("components/ask/HistoryDrawer.tsx")).toContain('paddingBottom: "calc(10px + var(--memento-tabbar-inset, 0px))"');
    // Media viewer drawer on phones
    expect(read("components/viewers/MediaInspectorPanel.tsx")).toContain("max-lg:pb-[calc(env(safe-area-inset-bottom,0px)+var(--memento-tabbar-inset,0px))]");
    // Full-screen consoles hide the running-agents chip that would cover their back button / title
    expect(read("app/memory/page.tsx")).toContain("memento-fullscreen-panel");
    expect(read("app/memory/persona/page.tsx")).toContain("memento-fullscreen-panel");
    expect(read("app/skills/page.tsx")).toContain("memento-fullscreen-panel");
    // ...and are opaque on phones, so the page underneath doesn't bleed through their tabs
    expect(read("app/memory/page.tsx")).toContain("memento-fullscreen-panel lg:col-span-7 h-full flex flex-col min-h-0 bg-[var(--aurora-surface)] max-lg:bg-[var(--aurora-surface-solid)]");
    expect(read("app/memory/persona/page.tsx")).toContain("memento-fullscreen-panel lg:col-span-7 h-full flex flex-col min-h-0 bg-[var(--aurora-surface)] max-lg:bg-[var(--aurora-surface-solid)]");
    expect(read("app/skills/page.tsx")).toContain("max-lg:bg-[var(--aurora-surface-solid)]");
    // ...and clear the floating tab bar + safe area inside their touch scroll viewports
    for (const p of ["app/memory/page.tsx", "app/memory/persona/page.tsx", "app/skills/page.tsx"]) {
      const src = read(p);
      expect(src).toContain("max-lg:pb-[calc(var(--memento-tabbar-inset,0px)+env(safe-area-inset-bottom,0px)+28px)]");
      expect(src).toContain("overscroll-contain");
    }
    // ...and keep KPI tiles out of the sticky phone header so lists aren't squeezed into half the screen
    expect(read("app/memory/page.tsx")).toContain("hidden lg:grid lg:grid-cols-3");
    expect(read("app/memory/persona/page.tsx")).toContain("hidden lg:grid lg:grid-cols-3");
    expect(read("app/skills/page.tsx")).toContain("hidden lg:grid lg:grid-cols-3");
    // ...and never let long rule keys overflow across the focus button
    expect(read("app/memory/page.tsx")).not.toMatch(/shrink-0">\s*\{child\.key\}/);
    expect(read("components/agent/ActiveRunsMonitor.tsx")).toContain("memento-active-runs-dock");
    expect(read("app/globals.css")).toContain("body:has(.memento-fullscreen-panel) .memento-active-runs-dock");
  });

  it("lines the phone composer up with the floating tab bar and keeps its summary row to one readable line", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const css = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/globals.css"), "utf8").replace(/\r\n/g, "\n");
    const ask =
      fs.readFileSync(path.join(repoRoot, "apps/web/src/app/ask/page.tsx"), "utf8").replace(/\r\n/g, "\n") +
      fs.readFileSync(path.join(repoRoot, "apps/web/src/components/ask/AskConfigSummaryBar.tsx"), "utf8").replace(/\r\n/g, "\n");
    expect(css).toContain("padding-bottom: max(2px, calc(var(--memento-tabbar-inset, 0px) - 2px))");
    expect(css).toContain("html.memento-glass-tabbar .ask-footer-card {\n  border-radius: 22px");
    // tab bar stays permanently full-width while scrolling (never shrinks into a corner pill)
    expect(css).toContain("--memento-tabbar-compact-ok: 0;");
    expect(css).not.toContain("--memento-tabbar-compact-ok: 1;");
    expect(css).not.toContain("memento-tabbar-compact footer[data-ask-footer=\"true\"]");
    // phones: device as a dot, model without the vendor prefix, effort/session in the panel
    expect(ask).toContain('selectedModel.replace(/^(claude|gpt|gemini)-/i, "")');
    expect(ask).toMatch(/className="hidden sm:inline-flex"\s*style=\{\{\s*alignItems: "center",/);
  });

  it("defines scrollbar hiding utilities, clears floating tab bar in overlays, and preserves brand contrast", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const read = (f: string) => fs.readFileSync(path.join(repoRoot, "apps/web/src", f), "utf8").replace(/\r\n/g, "\n");

    const css = read("app/globals.css");
    expect(css).toContain(".no-scrollbar,");
    expect(css).toContain(".scrollbar-none {");
    expect(css).toContain('input:not([type]),');

    // Public header uses official MementoMark and primary violet CTA (never washed-out light lavender)
    const publicFrame = read("components/layout/PublicPageFrame.tsx");
    expect(publicFrame).toContain("<MementoMark");
    expect(publicFrame).toContain("var(--aurora-primary-grad)");
    expect(read("app/support/page.tsx")).toContain("var(--aurora-primary-grad)");

    // WeChat passcode stays single-line with non-wrapping copy badge on 375px viewports
    const wechat = read("app/auth/wechat-login.tsx");
    expect(wechat).toContain('whiteSpace: "nowrap"');
    expect(wechat).not.toContain("var(--aurora-bg3)");

    // Fixed overlays and modals respect --memento-tabbar-inset
    for (const rel of [
      "components/ask/SourcesDrawer.tsx",
      "components/CommandPalette.tsx",
      "components/quota/AgentQuotaPopover.tsx",
      "components/server/ServerSwitchModal.tsx",
      "components/ShareModal.tsx",
      "components/devices/AgentLogin.tsx",
      "components/devices/DevicesView.tsx",
      "components/UserMenu.tsx",
    ]) {
      expect(read(rel), `${rel} should respect --memento-tabbar-inset`).toContain("--memento-tabbar-inset");
    }

    // No illegible text-slate-900 on purple accent buttons/checkboxes
    expect(read("app/ask/page.tsx")).not.toContain("bg-[var(--aurora-accent)] border-[var(--aurora-accent)] text-slate-900");
    expect(read("app/s/[token]/page.tsx")).not.toContain("bg-[var(--aurora-accent)] text-slate-900");
  });

  it("keeps official App Icon consistent across favicon.ico, sw.js, layout, and skins, and reflects standalone-first content", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const webIco = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/favicon.ico"));
    const desktopIco = fs.readFileSync(path.join(repoRoot, "apps/desktop/build/icon.ico"));
    expect(webIco.equals(desktopIco)).toBe(true);

    const sw = fs.readFileSync(path.join(repoRoot, "apps/web/public/sw.js"), "utf8").replace(/\r\n/g, "\n");
    expect(sw).toContain('CACHE_NAME = "memento-static-v4"');
    expect(sw).toContain("BYPASS_ICON_PATH");
    expect(sw).toContain("memento-artwork");

    const mediaSession = fs.readFileSync(path.join(repoRoot, "apps/web/src/components/viewers/media-session.ts"), "utf8").replace(/\r\n/g, "\n");
    expect(mediaSession).toContain("/memento-artwork-512.png?v=3");

    const themeCtx = fs.readFileSync(path.join(repoRoot, "apps/web/src/lib/theme-context.tsx"), "utf8").replace(/\r\n/g, "\n");
    expect(themeCtx).toContain('/favicon-aurora.svg?v=4');
    expect(themeCtx).not.toContain("/favicon-${skin}.svg");

    // Legacy obsolete favicons are removed, and favicon.svg / favicon-aurora.svg match identically
    expect(fs.existsSync(path.join(repoRoot, "apps/web/public/favicon-arc.svg"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, "apps/web/public/favicon-baseline.svg"))).toBe(false);
    const favSvg = fs.readFileSync(path.join(repoRoot, "apps/web/public/favicon.svg"), "utf8").replace(/\r\n/g, "\n");
    const favAuroraSvg = fs.readFileSync(path.join(repoRoot, "apps/web/public/favicon-aurora.svg"), "utf8").replace(/\r\n/g, "\n");
    expect(favSvg).toBe(favAuroraSvg);
    expect(favSvg).toContain("translate(-14, -11.5)");

    // PWA manifest splits `any` and `maskable` icons and web notifications have a monochrome badge
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/web/public/manifest.json"), "utf8").replace(/\r\n/g, "\n")) as {
      icons: Array<{ src: string; purpose?: string }>;
    };
    expect(manifest.icons.some((i) => i.purpose === "any")).toBe(true);
    expect(manifest.icons.some((i) => i.purpose === "maskable")).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "apps/web/public/notification-badge.png"))).toBe(true);

    // Desktop macOS 26 Tahoe native Icon Composer bundle & mobile Android notification icon exist
    expect(fs.existsSync(path.join(repoRoot, "apps/desktop/build/AppIcon.icon/icon.json"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "apps/mobile/assets/notification-icon.png"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "apps/mobile/assets/icon-dark.png"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "apps/mobile/assets/icon-tinted.png"))).toBe(true);

    const zh = fs.readFileSync(path.join(repoRoot, "apps/web/src/lib/i18n/zh-CN.ts"), "utf8").replace(/\r\n/g, "\n");
    const en = fs.readFileSync(path.join(repoRoot, "apps/web/src/lib/i18n/en-US.ts"), "utf8").replace(/\r\n/g, "\n");
    expect(zh).not.toContain("FastAPI + PostgreSQL");
    expect(en).not.toContain("FastAPI + PostgreSQL");
    expect(zh).toContain("默认单机模式");
    expect(en).toContain("Standalone by Default");

    // Standalone login hides WeChat tab when server does not enable WeChat, and first-user register hides invite code
    const loginPage = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/auth/login/page.tsx"), "utf8").replace(/\r\n/g, "\n");
    const registerPage = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/auth/register/page.tsx"), "utf8").replace(/\r\n/g, "\n");
    expect(loginPage).toContain("authOptions.wechat_enabled");
    expect(registerPage).toContain("mode && mode.has_any_user");
    expect(registerPage).toContain("openServerSwitchModal()");
    expect(registerPage).toContain('data-cursor="pointer"');
    expect(registerPage).toContain('className="app-region-no-drag"');
    expect(loginPage).toContain('data-cursor="pointer"');

    // Desktop static boot/offline pages must never mark full body as draggable (bleeds onto /auth/register on Windows)
    for (const staticHtml of ["apps/desktop/static/booting.html", "apps/desktop/static/offline.html"]) {
      const html = fs.readFileSync(path.join(repoRoot, staticHtml), "utf8").replace(/\r\n/g, "\n");
      const bodyMatch = html.match(/body\s*\{[\s\S]*?\}/);
      expect(bodyMatch?.[0], `${staticHtml} body must explicitly opt out of drag`).toContain("-webkit-app-region: no-drag");
      expect(bodyMatch?.[0], `${staticHtml} body must not set full-window drag`).not.toContain("-webkit-app-region: drag");
      expect(html).toContain(".titlebar-drag");
    }

    // ServerSwitchModal portals into document.body with explicit no-drag protection
    const modalSrc = fs.readFileSync(path.join(repoRoot, "apps/web/src/components/server/ServerSwitchModal.tsx"), "utf8").replace(/\r\n/g, "\n");
    expect(modalSrc).toContain("createPortal(");
    expect(modalSrc).toContain('className="app-region-no-drag"');

    // Global CSS explicitly resets app-region on html/body and interactive elements, and honors data-cursor="pointer"
    const globalsCss = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/globals.css"), "utf8").replace(/\r\n/g, "\n");
    expect(globalsCss).toContain("html,\nbody {\n  -webkit-app-region: no-drag;\n}");
    expect(globalsCss).toContain('html[data-client="desktop"] [data-cursor="pointer"]');
  });
});

