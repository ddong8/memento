import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
  protocolHandler: null as ((request: Request) => Promise<Response>) | null,
}));

vi.mock("electron", () => ({
  net: { fetch: vi.fn() },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn((_scheme: string, fn: (request: Request) => Promise<Response>) => {
      electronMocks.protocolHandler = fn;
    }),
  },
}));

import { extractCollectorTokenFromProfile, HANDOFF_TIMEOUT_MS } from "../src/desktop-auth";
import { registerMementoMediaProtocol } from "../src/desktop-media-protocol";
import {
  desktopDiagLogger,
  getDesktopDiagEntries,
  logDesktopDiag,
  logDesktopDiagIfUnexpected,
  resetDesktopDiagState,
} from "../src/diag-log";

import {
  authorizeMementoMediaRequest,
  buildContextMenuItems,
  buildMediaCorsHeaders,
  classifyWillNavigate,
  normalizeMenuItems,
  createNotificationDeduper,
  getMediaMimeType,
  getTodayKey,
  isSensitiveLocalPath,
  loadDesktopPrefs,
  normalizeDesktopAppName,
  normalizeDesktopSkin,
  normalizeDesktopTheme,
  normalizeOptionalDesktopSkin,
  parseByteRange,
  mediaRemoteUrl,
  parseMementoMediaFilePath,
  probeDaemonAfterResume,
  resolveEffectiveDarkTheme,
  resolveSameOriginAppPath,
  resolveWindowBackgroundColor,
  saveDesktopPrefs,
  shouldPromptNativeServerSwitchConfirm,
  validateSwitchServerUrl,
} from "../src/helpers";

describe("media byte ranges", () => {
  const size = 1000;
  it("a plain range, and an open end runs to the last byte", () => {
    expect(parseByteRange("bytes=0-99", size)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange("bytes=900-", size)).toEqual({ start: 900, end: 999 });
  });

  it("bytes=-N is the last N bytes, not the first N + 1", () => {
    expect(parseByteRange("bytes=-100", size)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange("bytes=-5000", size)).toEqual({ start: 0, end: 999 });
  });

  it("an end past the file is cut to its last byte, so Content-Length matches the body", () => {
    expect(parseByteRange("bytes=0-99999999", size)).toEqual({ start: 0, end: 999 });
  });

  it("past the end or backwards is a 416; anything else is the whole file", () => {
    expect(parseByteRange("bytes=1000-", size)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=500-100", size)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=-0", size)).toBe("unsatisfiable");
    for (const h of [null, undefined, "", "bytes=-", "items=0-1", "bytes=0-1,5-9", "bytes=abc-"]) expect(parseByteRange(h, size)).toBeNull();
  });
});

describe("memento-media URLs", () => {
  it("the host Chromium makes of the first path segment is put back", () => {
    expect(parseMementoMediaFilePath("memento-media://local/Users/me/a%20b.mp4", "darwin")).toBe("/Users/me/a b.mp4");
    expect(parseMementoMediaFilePath("memento-media://users/me/v.mp4", "darwin")).toBe("/users/me/v.mp4");
    expect(parseMementoMediaFilePath("memento-media://local/C:/Users/me/v.mp4", "win32")).toBe("C:/Users/me/v.mp4");
    // Git Bash paths from agents on Windows, and names with "#" / "?" encoded per segment
    expect(parseMementoMediaFilePath("memento-media://local/c/Users/me/v.mp4", "win32")).toBe("C:/Users/me/v.mp4");
    expect(parseMementoMediaFilePath("memento-media://local/C%3A/Users/me/a%23b%3F.png", "win32")).toBe("C:/Users/me/a#b?.png");
    expect(parseMementoMediaFilePath("memento-media://local/Users/me/a.png?remote=x", "darwin")).toBe("/Users/me/a.png");
  });

  it("falls back only to the device-file routes of memento's own server", () => {
    const relay = "https://mem.ihasy.com/api/devices/abc/files/stream/a.png?path=%2Fx%2Fa.png&token=t";
    const url = (remote: string) => `memento-media://local/x/a.png?remote=${encodeURIComponent(remote)}`;
    expect(mediaRemoteUrl(url(relay), ["https://mem.ihasy.com"])).toBe(relay);
    expect(mediaRemoteUrl(url(relay), ["https://other.example"])).toBeNull();
    expect(mediaRemoteUrl(url("https://mem.ihasy.com/api/auth/me"), ["https://mem.ihasy.com"])).toBeNull();
    expect(mediaRemoteUrl("memento-media://local/x/a.png", ["https://mem.ihasy.com"])).toBeNull();
    expect(mediaRemoteUrl(url("not a url"), ["https://mem.ihasy.com"])).toBeNull();
  });

  it("types by extension", () => {
    expect(getMediaMimeType("/a/B.MOV")).toBe("video/quicktime");
    expect(getMediaMimeType("/a/sub.vtt")).toBe("text/vtt; charset=utf-8");
    expect(getMediaMimeType("/a/noext")).toBe("application/octet-stream");
  });
});

describe("desktop notifications", () => {
  it("the same one twice within the window is shown once, with or without its prefix", () => {
    let t = 0;
    const dup = createNotificationDeduper(120_000, () => t);
    expect(dup("Memento", "任务完成：部署好了")).toBe(false);
    expect(dup("Memento", "任务完成：部署好了")).toBe(true);
    expect(dup("Memento", "部署好了")).toBe(true);
    t = 121_000;
    expect(dup("Memento", "任务完成：部署好了")).toBe(false);
  });
});

describe("app usage", () => {
  it("names apps one way and drops system shells", () => {
    expect(normalizeDesktopAppName("Code")).toBe("VS Code");
    expect(normalizeDesktopAppName("Google Chrome Helper")).toBe("Google Chrome");
    expect(normalizeDesktopAppName("loginwindow")).toBe("");
    expect(normalizeDesktopAppName("  ")).toBe("");
    expect(normalizeDesktopAppName("iTerm2")).toBe("iTerm2");
  });

  it("keys a day by local date", () => {
    expect(getTodayKey(new Date(2026, 9, 7, 23, 59))).toBe("2026-10-07");
  });
});

describe("page menus shown as system menus", () => {
  it("keeps plain labelled items and tidy separators", () => {
    expect(
      normalizeMenuItems([
        { type: "separator" },
        { id: "export", label: "  导出 Markdown " },
        { type: "separator" },
        { type: "separator" },
        { id: "select", label: "多选", checked: true },
        { id: "x", label: "" },
        null,
        { id: "off", label: "不可用", enabled: false },
        { type: "separator" },
      ]),
    ).toEqual([
      { id: "export", label: "导出 Markdown" },
      { id: "", label: "", type: "separator" },
      { id: "select", label: "多选", checked: true },
      { id: "off", label: "不可用", enabled: false },
    ]);
  });

  it("rejects what isn't a list and caps its size", () => {
    expect(normalizeMenuItems("x")).toEqual([]);
    expect(normalizeMenuItems(Array.from({ length: 100 }, (_, i) => ({ id: String(i), label: `项 ${i}` }))).length).toBe(40);
    expect(normalizeMenuItems([{ label: "a".repeat(500) }])[0]?.label.length).toBe(120);
  });
});

describe("same-origin window.open / target=_blank interception", () => {
  const origins = ["https://mem.ihasy.com"];

  it("keeps same-origin app routes inside the desktop window", () => {
    expect(resolveSameOriginAppPath("https://mem.ihasy.com/studio", origins)).toBe("/studio");
    expect(resolveSameOriginAppPath("https://mem.ihasy.com/studio?project=p1&episode=ep1#shots", origins)).toBe(
      "/studio?project=p1&episode=ep1#shots",
    );
    expect(resolveSameOriginAppPath("https://mem.ihasy.com/ask?id=conv_1", origins)).toBe("/ask?id=conv_1");
  });

  it("lets API, public share, external, and non-HTTP URLs open externally", () => {
    expect(resolveSameOriginAppPath("https://mem.ihasy.com/api/media/video/a.mp4", origins)).toBeNull();
    expect(resolveSameOriginAppPath("https://mem.ihasy.com/s/share-token", origins)).toBeNull();
    expect(resolveSameOriginAppPath("https://github.com/ddong8/memento", origins)).toBeNull();
    expect(resolveSameOriginAppPath("mailto:test@example.com", origins)).toBeNull();
    expect(resolveSameOriginAppPath("not a url", origins)).toBeNull();
  });

  it("treats localhost and 127.0.0.1 on the same port as same-origin in-app routes", () => {
    expect(resolveSameOriginAppPath("http://localhost:8770/ask?id=1", ["http://127.0.0.1:8770"])).toBe("/ask?id=1");
  });
});

describe("will-navigate classification & server-switch browser loop protection", () => {
  it("allows current app origins, loopback equivalents, bundled file pages, about:blank, and github OAuth", () => {
    expect(
      classifyWillNavigate({
        targetUrl: "https://mem.ihasy.com/auth/login",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: false,
      }),
    ).toBe("allow");
    expect(
      classifyWillNavigate({
        targetUrl: "http://localhost:8770/ask",
        currentUrl: "http://127.0.0.1:8770/auth/login",
        appOrigins: ["http://127.0.0.1:8770"],
        switchingServer: false,
      }),
    ).toBe("allow");
    expect(
      classifyWillNavigate({
        targetUrl: "file:///Applications/Memento.app/Contents/Resources/app.asar/dist/static/booting.html?mode=switch",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["http://127.0.0.1:8770"],
        switchingServer: true,
      }),
    ).toBe("allow");
    expect(
      classifyWillNavigate({
        targetUrl: "about:blank",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["http://127.0.0.1:8770"],
        switchingServer: true,
      }),
    ).toBe("allow");
    expect(
      classifyWillNavigate({
        targetUrl: "https://github.com/login/oauth/authorize?client_id=abc",
        currentUrl: "https://mem.ihasy.com/auth/login",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: false,
      }),
    ).toBe("allow");
  });

  it("blocks all renderer HTTP(S) navigations (even same-origin 401 redirects) during an active server switch", () => {
    expect(
      classifyWillNavigate({
        targetUrl: "http://127.0.0.1:8770/auth/login",
        currentUrl: "http://127.0.0.1:8770/ask",
        appOrigins: ["http://127.0.0.1:8770"],
        switchingServer: true,
      }),
    ).toBe("ignore");
    expect(
      classifyWillNavigate({
        targetUrl: "http://127.0.0.1:8770/auth/login",
        currentUrl: "http://127.0.0.1:8770/ask",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: true,
      }),
    ).toBe("ignore");
    expect(
      classifyWillNavigate({
        targetUrl: "https://mem.ihasy.com/auth/login",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["http://127.0.0.1:8770"],
        switchingServer: true,
      }),
    ).toBe("ignore");
  });

  it("recovers the window instead of opening external tabs when a stale origin redirects to /auth/login", () => {
    expect(
      classifyWillNavigate({
        targetUrl: "http://127.0.0.1:8770/auth/login",
        currentUrl: "http://127.0.0.1:8770/ask",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: false,
      }),
    ).toBe("recover-app");
    expect(
      classifyWillNavigate({
        targetUrl: "https://mem.ihasy.com/auth/login",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["http://127.0.0.1:8770"],
        switchingServer: false,
      }),
    ).toBe("recover-app");
    // Late queued navigation arriving after window already loaded booting.html (file://) must be ignored, not opened externally
    expect(
      classifyWillNavigate({
        targetUrl: "https://mem.ihasy.com/auth/login",
        currentUrl: "file:///Applications/Memento.app/Contents/Resources/app.asar/dist/static/booting.html?mode=standalone",
        appOrigins: ["http://127.0.0.1:8770"],
        switchingServer: false,
      }),
    ).toBe("ignore");
    // Lingering redirect targeting an origin we just switched away from recovers in-app instead of opening a browser tab
    expect(
      classifyWillNavigate({
        targetUrl: "http://127.0.0.1:8770/auth/login",
        currentUrl: "https://mem.ihasy.com/auth/login",
        appOrigins: ["https://mem.ihasy.com"],
        previousOrigins: ["http://127.0.0.1:8770"],
        switchingServer: false,
      }),
    ).toBe("recover-app");
  });

  it("still opens genuine third-party links and mailto externally, while rejecting unsafe schemes", () => {
    expect(
      classifyWillNavigate({
        targetUrl: "https://docs.example.com/guide",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: false,
      }),
    ).toBe("open-external");
    expect(
      classifyWillNavigate({
        targetUrl: "mailto:support@ihasy.com",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: false,
      }),
    ).toBe("open-external");
    expect(
      classifyWillNavigate({
        targetUrl: "javascript:alert(1)",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: false,
      }),
    ).toBe("ignore");
    expect(
      classifyWillNavigate({
        targetUrl: "memento-media://local/tmp/video.mp4",
        currentUrl: "https://mem.ihasy.com/ask",
        appOrigins: ["https://mem.ihasy.com"],
        switchingServer: false,
      }),
    ).toBe("ignore");
  });
});

describe("desktop theme persistence, context menu dedup, and server switch helpers", () => {
  it("persists desktop theme & skin preferences with backward compatibility and resolves exact startup background colors for all 3 skins", () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-prefs-"));
    try {
      const prefsFile = join(dir, "desktop-prefs.json");
      expect(loadDesktopPrefs(prefsFile)).toEqual({ themeSource: "system" });

      // Backward compatibility: legacy prefs without desktopSkin omit the field and default to aurora
      writeFileSync(prefsFile, JSON.stringify({ themeSource: "dark" }) + "\n", "utf8");
      const legacyPrefs = loadDesktopPrefs(prefsFile);
      expect(legacyPrefs).toEqual({ themeSource: "dark" });
      expect(normalizeDesktopSkin(legacyPrefs.desktopSkin)).toBe("aurora");

      // Invalid skin on disk is ignored cleanly (backward-compatible fallback to aurora)
      writeFileSync(prefsFile, JSON.stringify({ themeSource: "light", desktopSkin: "unknown-skin" }) + "\n", "utf8");
      expect(loadDesktopPrefs(prefsFile)).toEqual({ themeSource: "light" });
      expect(normalizeOptionalDesktopSkin("unknown-skin")).toBeUndefined();
      expect(normalizeDesktopSkin("unknown-skin")).toBe("aurora");

      // Round-trip persistence for all 3 skins
      for (const skin of ["aurora", "arc", "baseline"] as const) {
        saveDesktopPrefs(prefsFile, { themeSource: "dark", desktopSkin: skin });
        expect(loadDesktopPrefs(prefsFile)).toEqual({ themeSource: "dark", desktopSkin: skin });
      }

      saveDesktopPrefs(prefsFile, { themeSource: "light" });
      expect(loadDesktopPrefs(prefsFile)).toEqual({ themeSource: "light" });

      expect(normalizeDesktopTheme("dark")).toBe("dark");
      expect(normalizeDesktopTheme("light")).toBe("light");
      expect(normalizeDesktopTheme("invalid")).toBe("system");

      expect(resolveEffectiveDarkTheme("dark", false)).toBe(true);
      expect(resolveEffectiveDarkTheme("light", true)).toBe(false);
      expect(resolveEffectiveDarkTheme("system", true)).toBe(true);
      expect(resolveEffectiveDarkTheme("system", false)).toBe(false);

      // Default skin (aurora) backward-compatible 1-arg signature
      expect(resolveWindowBackgroundColor(true)).toBe("#161920");
      expect(resolveWindowBackgroundColor(false)).toBe("#FFFFFF");

      // All 3 skins x light/dark (boolean and "dark"|"light" theme forms)
      expect(resolveWindowBackgroundColor(true, "aurora")).toBe("#161920");
      expect(resolveWindowBackgroundColor(false, "aurora")).toBe("#FFFFFF");
      expect(resolveWindowBackgroundColor("dark", "aurora")).toBe("#161920");
      expect(resolveWindowBackgroundColor("light", "aurora")).toBe("#FFFFFF");

      expect(resolveWindowBackgroundColor(true, "arc")).toBe("#161513");
      expect(resolveWindowBackgroundColor(false, "arc")).toBe("#FFFFFF");
      expect(resolveWindowBackgroundColor("dark", "arc")).toBe("#161513");
      expect(resolveWindowBackgroundColor("light", "arc")).toBe("#FFFFFF");

      expect(resolveWindowBackgroundColor(true, "baseline")).toBe("#131917");
      expect(resolveWindowBackgroundColor(false, "baseline")).toBe("#FFFFFF");
      expect(resolveWindowBackgroundColor("dark", "baseline")).toBe("#131917");
      expect(resolveWindowBackgroundColor("light", "baseline")).toBe("#FFFFFF");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never duplicates the copy item when text is selected inside an editable input", () => {
    const editableSelected = buildContextMenuItems({ selectionText: "hello", isEditable: true });
    const copyCount = editableSelected.filter((item) => "role" in item && item.role === "copy").length;
    expect(copyCount).toBe(1);
    expect(editableSelected.some((item) => "role" in item && item.role === "paste")).toBe(true);

    const readOnlySelected = buildContextMenuItems({ selectionText: "hello", isEditable: false });
    expect(readOnlySelected.filter((item) => "role" in item && item.role === "copy")).toHaveLength(1);
    expect(readOnlySelected.some((item) => "role" in item && item.role === "paste")).toBe(false);

    const readOnlyEmpty = buildContextMenuItems({ selectionText: "", isEditable: false });
    expect(readOnlyEmpty).toEqual([{ label: "全选", role: "selectAll" }]);
  });

  it("handles server switch confirmation policy and URL validation consistently", () => {
    // Renderer-originated server:set MUST ALWAYS prompt regardless of confirmed/skipConfirm/resetAuth
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: true })).toBe(true);
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: false })).toBe(true);
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: false, confirmed: true })).toBe(true);
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: false, skipConfirm: true })).toBe(true);
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: true, confirmed: true, skipConfirm: true })).toBe(true);
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: true, source: "renderer", confirmed: true })).toBe(true);
    // Only trusted internal main-process paths with confirmed: true may skip the prompt
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: true, source: "main", confirmed: true })).toBe(false);
    expect(shouldPromptNativeServerSwitchConfirm({ resetAuth: true, source: "main", confirmed: false })).toBe(true);

    expect(validateSwitchServerUrl("https://mem.ihasy.com/")).toEqual({ ok: true, url: "https://mem.ihasy.com" });
    expect(validateSwitchServerUrl("http://192.168.1.239:8001/")).toEqual({ ok: true, url: "http://192.168.1.239:8001" });
    expect(validateSwitchServerUrl("http://127.0.0.1:8770")).toEqual({ ok: true, url: "http://127.0.0.1:8770" });
    expect(validateSwitchServerUrl("ftp://bad.example")).toEqual({
      ok: false,
      error: "服务器地址必须以 http:// 或 https:// 开头",
    });
    expect(validateSwitchServerUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateSwitchServerUrl("https://user:pass@mem.ihasy.com").ok).toBe(false);
    expect(validateSwitchServerUrl("https://other.example", "https://corp.example")).toEqual({
      ok: false,
      error: "这台电脑的管理员已指定服务器 https://corp.example，不能切换",
    });
  });
});

describe("desktop IPC, memento-media security boundaries, and resume daemon probe", () => {
  it("isSensitiveLocalPath blocks credential directories, files, traversal, and Windows variants while allowing normal files", () => {
    const blockedPosix = [
      "/Users/alice/.ssh/id_rsa",
      "/Users/alice/.ssh/config",
      "/Users/alice/projects/../.ssh/authorized_keys",
      "/home/bob/.aws/credentials",
      "/home/bob/.gnupg/private-keys-v1.d/key.key",
      "/home/bob/.kube/config",
      "/Users/alice/.npmrc",
      "/Users/alice/work/.npmrc",
      "/Users/alice/.netrc",
      "/Users/alice/.git-credentials",
      "/Users/alice/.memento/collector.json",
      "/Users/alice/.memento/daemon.json",
      "/Users/alice/.memento/remote_exec_key",
      "/Users/alice/.memento/remote_exec_key.pub",
      "/Users/alice/.memento/server-data/.env",
      "/Users/alice/.memento/server-data/mobile-connect.json",
      "/Users/alice/.memento/server-data/pg/PG_VERSION",
      "/Users/alice/.memento/server-data/backups/migrate-2026.zip",
      "/Users/alice/dev/app/.env",
      "/Users/alice/dev/app/.env.local",
      "/Users/alice/dev/app/.env.production",
      "/Users/alice/.azure/accessTokens.json",
      "/Users/alice/.config/gcloud/credentials.db",
      "/Users/alice/Library/Keychains/login.keychain-db",
      "/Library/KEYCHAINS/System.keychain",
      "/etc/shadow",
      "/etc/sudoers",
      "",
      "/tmp/safe.txt\0.ssh",
    ];
    for (const p of blockedPosix) {
      expect(isSensitiveLocalPath(p, "darwin"), `should block ${p}`).toBe(true);
    }

    const blockedWin = [
      "C:\\Users\\Alice\\.ssh\\id_ed25519",
      "C:\\Users\\Alice\\work\\..\\.aws\\credentials",
      "C:\\Users\\Alice\\.Memento\\Collector.json",
      "C:\\Users\\Alice\\.memento\\daemon.json",
      "C:\\Users\\Alice\\.memento\\server-data\\.env",
      "C:\\Users\\Alice\\dev\\app\\.env",
      "C:\\Windows\\System32\\config\\SAM",
      "C:\\Users\\Alice\\_netrc",
    ];
    for (const p of blockedWin) {
      expect(isSensitiveLocalPath(p, "win32"), `should block ${p}`).toBe(true);
    }

    const allowed = [
      "/Users/alice/dev/memento/README.md",
      "/Users/alice/Desktop/demo.mp4",
      "/Users/alice/.memento/logs/desktop-daemon.log",
      "/Users/alice/.memento/USER_BLUEPRINT.md",
      "/Users/alice/dev/app/.env.example",
      "C:\\Users\\Alice\\Documents\\report.pdf",
    ];
    for (const p of allowed) {
      expect(isSensitiveLocalPath(p, p.startsWith("C:") ? "win32" : "darwin"), `should allow ${p}`).toBe(false);
    }
  });

  it("authorizeMementoMediaRequest & buildMediaCorsHeaders enforce strict origin matching with zero wildcard CORS", () => {
    const origins = ["https://mem.ihasy.com", "http://127.0.0.1:8770"];

    // Matching Origin echoes exact Origin + Vary
    const okCloud = authorizeMementoMediaRequest({
      originHeader: "https://mem.ihasy.com",
      refererHeader: "https://mem.ihasy.com/ask",
      allowedOrigins: origins,
    });
    expect(okCloud).toEqual({ allowed: true, corsOrigin: "https://mem.ihasy.com" });
    expect(buildMediaCorsHeaders(okCloud.corsOrigin, { "Content-Type": "video/mp4" })).toEqual({
      "Content-Type": "video/mp4",
      "Access-Control-Allow-Origin": "https://mem.ihasy.com",
      Vary: "Origin",
    });

    // Loopback equivalent localhost <-> 127.0.0.1 echoes the exact requester origin
    const okLocal = authorizeMementoMediaRequest({
      originHeader: "http://localhost:8770",
      allowedOrigins: origins,
    });
    expect(okLocal).toEqual({ allowed: true, corsOrigin: "http://localhost:8770" });

    // Non-CORS internal renderer media tag without Origin/Referer allowed ONLY when window is on Memento origin
    expect(
      authorizeMementoMediaRequest({
        allowedOrigins: origins,
        currentWindowUrl: "https://mem.ihasy.com/ask?id=1",
      }),
    ).toEqual({ allowed: true, corsOrigin: null });
    expect(buildMediaCorsHeaders(null, { "Content-Type": "image/png" })).toEqual({ "Content-Type": "image/png" });

    // Third-party Origin / Referer / null Origin / window on GitHub OAuth are all rejected
    expect(
      authorizeMementoMediaRequest({
        originHeader: "https://evil.example.com",
        allowedOrigins: origins,
      }),
    ).toEqual({ allowed: false, corsOrigin: null });
    expect(
      authorizeMementoMediaRequest({
        originHeader: "null",
        allowedOrigins: origins,
      }),
    ).toEqual({ allowed: false, corsOrigin: null });
    expect(
      authorizeMementoMediaRequest({
        refererHeader: "https://github.com/login/oauth/authorize",
        allowedOrigins: origins,
      }),
    ).toEqual({ allowed: false, corsOrigin: null });
    expect(
      authorizeMementoMediaRequest({
        allowedOrigins: origins,
        currentWindowUrl: "https://github.com/login/oauth/authorize",
      }),
    ).toEqual({ allowed: false, corsOrigin: null });
  });

  it("probeDaemonAfterResume posts /ws/probe with Bearer token and silently tolerates 404 or offline daemon", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "not found" }), { status: 404 }))
      .mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const readInfo = async () => ({ port: 49123, token: "secret-daemon-tok" });
    expect(await probeDaemonAfterResume(readInfo, fetchMock)).toBe("ok");
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:49123/ws/probe",
      expect.objectContaining({
        method: "POST",
        headers: { Authorization: "Bearer secret-daemon-tok" },
      }),
    );

    expect(await probeDaemonAfterResume(readInfo, fetchMock)).toBe("unsupported");
    expect(await probeDaemonAfterResume(readInfo, fetchMock)).toBe("skipped");
    expect(await probeDaemonAfterResume(async () => undefined, fetchMock)).toBe("skipped");
  });

  it("enforces origin-scoped CORS (never wildcard *) on memento-media://, validates @memento/core auth/diag contracts, and keeps handoff timeout at 3.5s", async () => {
    expect(HANDOFF_TIMEOUT_MS).toBe(3_500);

    // 1) @memento/core shared auth profile contract extraction
    expect(
      extractCollectorTokenFromProfile({
        user_id: "u-1",
        role: "owner",
        scope: "full",
        collector_token: "ct_valid_123",
      }),
    ).toBe("ct_valid_123");
    expect(extractCollectorTokenFromProfile({ collector_token: "ct_legacy_1" })).toBe("ct_legacy_1");
    expect(extractCollectorTokenFromProfile({ scope: "bogus_scope", collector_token: "ct_bad" })).toBeNull();

    // 2) @memento/core diagnostic logger redaction, throttling, and benign error suppression
    resetDesktopDiagState();
    const lines: string[] = [];
    desktopDiagLogger.setSink((line) => lines.push(line));
    try {
      expect(
        logDesktopDiag("test.redaction", new Error("failed Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig123456"), {
          token: "secret-val",
        }),
      ).toBe(true);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("[desktop:diag]");
      expect(lines[0]).not.toContain("secret-val");
      expect(lines[0]).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(getDesktopDiagEntries()).toHaveLength(1);
      const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
      expect(logDesktopDiagIfUnexpected("test.benign", enoent)).toBe(false);
    } finally {
      desktopDiagLogger.setSink(null);
      resetDesktopDiagState();
    }

    // 3) Live memento-media:// protocol handler checks origin-scoped CORS and sensitive-file blocking
    const dir = mkdtempSync(join(tmpdir(), "memento-media-proto-"));
    const sampleFile = join(dir, "clip.txt");
    const envFile = join(dir, ".env");
    writeFileSync(sampleFile, "hello-range-world");
    writeFileSync(envFile, "SECRET=1");
    try {
      electronMocks.protocolHandler = null;
      registerMementoMediaProtocol({
        getAllowedOrigins: () => ["https://mem.ihasy.com"],
        getCurrentWindowUrl: () => "https://mem.ihasy.com/ask",
      });
      const handler = electronMocks.protocolHandler!;
      expect(handler).toBeTypeOf("function");

      // Disallowed origin gets 403
      const blockedRes = await handler(
        new Request(`memento-media://local${sampleFile.startsWith("/") ? "" : "/"}${sampleFile}`, {
          headers: { origin: "https://evil.example" },
        }),
      );
      expect(blockedRes.status).toBe(403);

      // Allowed origin gets exact echoed Origin + Vary (NEVER wildcard "*") and supports HTTP 206 Range
      const okRes = await handler(
        new Request(`memento-media://local${sampleFile.startsWith("/") ? "" : "/"}${sampleFile}`, {
          headers: { origin: "https://mem.ihasy.com", range: "bytes=0-4" },
        }),
      );
      expect(okRes.status).toBe(206);
      expect(okRes.headers.get("Access-Control-Allow-Origin")).toBe("https://mem.ihasy.com");
      expect(okRes.headers.get("Access-Control-Allow-Origin")).not.toBe("*");
      expect(okRes.headers.get("Vary")).toBe("Origin");
      expect(await okRes.text()).toBe("hello");

      // Sensitive local files are blocked with 403 even from allowed origins
      const envRes = await handler(
        new Request(`memento-media://local${envFile.startsWith("/") ? "" : "/"}${envFile}`, {
          headers: { origin: "https://mem.ihasy.com" },
        }),
      );
      expect(envRes.status).toBe(403);
      expect(pathToFileURL(sampleFile).protocol).toBe("file:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
