import { describe, expect, it } from "vitest";

import {
  classifyWillNavigate,
  normalizeMenuItems,
  createNotificationDeduper,
  getMediaMimeType,
  getTodayKey,
  normalizeDesktopAppName,
  parseByteRange,
  mediaRemoteUrl,
  parseMementoMediaFilePath,
  resolveSameOriginAppPath,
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
