import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  NativeModules: {},
  Platform: { OS: "ios" },
  Share: { share: vi.fn(async () => ({ action: "sharedAction" })) },
}));

import {
  pickLruEvictionTargets,
  resolveShareableFileUrl,
  sanitizeMobileShareFilename,
  shouldAttachMobileAuthHeader,
} from "../src/lib/file-share";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const withAndroidFileShare = require("../plugins/withAndroidFileShare.js") as {
  applyAndroidFileShareManifest: (manifest: Record<string, unknown>) => Record<string, unknown>;
  patchMainApplicationKotlin: (contents: string) => string;
  SHARE_PATHS_XML: string;
};

describe("mobile native file share helpers & Android FileProvider plugin", () => {
  it("sanitizes filenames and resolves shareable HTTP(S) URLs safely", () => {
    expect(sanitizeMobileShareFilename("../secret/report.pdf")).toBe("report.pdf");
    expect(sanitizeMobileShareFilename("", "https://mem.ihasy.com/api/chat-attachments/demo.mp3?sig=x")).toBe("demo.mp3");
    expect(resolveShareableFileUrl("/api/chat-attachments/a.mp4", "https://mem.ihasy.com")).toBe(
      "https://mem.ihasy.com/api/chat-attachments/a.mp4",
    );
    expect(resolveShareableFileUrl("javascript:alert(1)", "https://mem.ihasy.com")).toBeNull();
  });

  it("attaches mobile Bearer token strictly to same-origin Memento server", () => {
    expect(shouldAttachMobileAuthHeader("https://mem.ihasy.com/api/media/1", "https://mem.ihasy.com")).toBe(true);
    expect(shouldAttachMobileAuthHeader("https://evil.example/api/media/1", "https://mem.ihasy.com")).toBe(false);
  });

  it("configures Android FileProvider and WeChat <queries> package idempotently", () => {
    const manifest: Record<string, unknown> = {
      manifest: {
        application: [{ $: {} }],
        queries: [{ intent: [] }],
      },
    };
    withAndroidFileShare.applyAndroidFileShareManifest(manifest);
    withAndroidFileShare.applyAndroidFileShareManifest(manifest);

    const m = manifest.manifest as {
      application: Array<{ provider?: Array<{ $: Record<string, string> }> }>;
      queries: Array<{ package?: Array<{ $: Record<string, string> }> }>;
    };
    const providers = m.application[0]!.provider || [];
    expect(providers.filter((p) => p.$["android:authorities"] === "${applicationId}.memento.fileprovider")).toHaveLength(1);
    const pkgs = m.queries[0]!.package || [];
    expect(pkgs.filter((p) => p.$["android:name"] === "com.tencent.mm")).toHaveLength(1);
    expect(withAndroidFileShare.SHARE_PATHS_XML).toContain('path="share_cache/"');
  });

  it("registers MementoFileSharePackage in MainApplication.kt once", () => {
    const sample = `
      packageList = PackageList(this).packages.apply {
        // add(MyReactNativePackage())
      }
    `;
    const once = withAndroidFileShare.patchMainApplicationKotlin(sample);
    const twice = withAndroidFileShare.patchMainApplicationKotlin(once);
    expect(once).toContain("add(MementoFileSharePackage())");
    expect(twice).toBe(once);
  });

  it("evicts oldest cached files by ascending modificationTime for true LRU behavior", () => {
    const entries = [
      { name: "newest.mp4", modificationTime: 5000 },
      { name: "mid.pdf", modificationTime: 3000 },
      { name: "missing-mtime.png", modificationTime: null },
      { name: "oldest.mp3", modificationTime: 1000 },
      { name: "recent.jpg", modificationTime: 4000 },
    ];

    // Below cache cap -> evict nothing
    expect(pickLruEvictionTargets(entries, 6)).toEqual([]);

    // At cap (5 entries, cap 5) -> evict 1 oldest entry to make room for incoming file
    expect(pickLruEvictionTargets(entries, 5).map((e) => e.name)).toEqual(["missing-mtime.png"]);

    // Over cap (5 entries, cap 3) -> evict 3 oldest entries in ascending modificationTime order
    expect(pickLruEvictionTargets(entries, 3).map((e) => e.name)).toEqual([
      "missing-mtime.png",
      "oldest.mp3",
      "mid.pdf",
    ]);

    // Input array is never mutated in place
    expect(entries.map((e) => e.name)).toEqual([
      "newest.mp4",
      "mid.pdf",
      "missing-mtime.png",
      "oldest.mp3",
      "recent.jpg",
    ]);
  });
});
