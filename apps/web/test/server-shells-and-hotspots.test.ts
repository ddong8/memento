import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import MarkdownViewer, {
  buildMarkdownSanitizeSchema,
  loadMathPlugins,
  loadRehypeExtras,
  splitMarkdownBlocksForStreaming,
  stripTransientStatusPrefix,
} from "../src/components/viewers/MarkdownViewer";
import {
  AgentQuotaPopover,
  DEFAULT_QUOTA_TOOLS_ORDER,
  normalizeToolKey,
  resolveQuotaToolsOrder,
} from "../src/components/quota/AgentQuotaPopover";

const SRC_ROOT = join(__dirname, "../src");

const SERVER_SHELL_PAGES = [
  "app/memory/page.tsx",
  "app/admin/page.tsx",
  "app/skills/page.tsx",
  "app/plans/page.tsx",
  "app/tasks/page.tsx",
  "app/projects/page.tsx",
  "app/daily/page.tsx",
  "app/app/page.tsx",
  "app/inbox/page.tsx",
] as const;

describe("Core pages Server Component shells & hotspot component facades", () => {
  it("keeps core route page.tsx files as Server Component shells with metadata and Suspense", () => {
    for (const rel of SERVER_SHELL_PAGES) {
      const source = readFileSync(join(SRC_ROOT, rel), "utf8");
      expect(source, `${rel} must not contain "use client"`).not.toMatch(/^\s*["']use client["']/m);
      expect(source, `${rel} must export Next.js metadata`).toMatch(/export const metadata\s*:\s*Metadata/);
      expect(source, `${rel} must wrap client view in Suspense`).toContain("<Suspense");
    }

    const searchPageSrc = readFileSync(join(SRC_ROOT, "app/search/page.tsx"), "utf8");
    expect(searchPageSrc).not.toMatch(/^\s*["']use client["']/m);
    expect(searchPageSrc).toMatch(/export const metadata\s*:\s*Metadata/);
    expect(searchPageSrc).toContain("redirect(");
    expect(existsSync(join(SRC_ROOT, "app/search/SearchClient.tsx"))).toBe(false);
  });

  it("keeps MarkdownViewer and AgentQuotaPopover facades under 500 lines with full exports preserved", () => {
    const markdownLines = readFileSync(join(SRC_ROOT, "components/viewers/MarkdownViewer.tsx"), "utf8").split("\n").length;
    const quotaLines = readFileSync(join(SRC_ROOT, "components/quota/AgentQuotaPopover.tsx"), "utf8").split("\n").length;

    expect(markdownLines).toBeLessThan(500);
    expect(quotaLines).toBeLessThan(500);

    expect(MarkdownViewer).toBeDefined();
    expect(typeof buildMarkdownSanitizeSchema).toBe("function");
    expect(typeof loadMathPlugins).toBe("function");
    expect(typeof loadRehypeExtras).toBe("function");
    expect(typeof splitMarkdownBlocksForStreaming).toBe("function");
    expect(typeof stripTransientStatusPrefix).toBe("function");

    expect(typeof AgentQuotaPopover).toBe("function");
    expect(Array.isArray(DEFAULT_QUOTA_TOOLS_ORDER)).toBe(true);
    expect(typeof normalizeToolKey).toBe("function");
    expect(typeof resolveQuotaToolsOrder).toBe("function");
  });
});
