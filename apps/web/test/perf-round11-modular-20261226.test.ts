import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  areMemoryTreesEqual,
  CATEGORY_COLORS,
  countMemoryTreeLeaves,
  filterMemoryTree,
  TYPE_COLORS,
  type MemoryTreeNode,
} from "../src/components/memory/memory-types";
import { AdminRequestError } from "../src/components/admin/AdminSharedUi";

const WEB_SRC = resolve(__dirname, "../src");

function readSrc(rel: string): string {
  return readFileSync(resolve(WEB_SRC, rel), "utf8");
}

function countLines(rel: string): number {
  return readSrc(rel).split("\n").length;
}

describe("Round 11 modularization guards: AdminClient & MemoryClient", () => {
  it("keeps AdminClient.tsx and MemoryClient.tsx strictly under 950 lines", () => {
    const adminLines = countLines("app/admin/AdminClient.tsx");
    const memoryLines = countLines("app/memory/MemoryClient.tsx");

    expect(adminLines).toBeLessThan(950);
    expect(memoryLines).toBeLessThan(950);
  });

  it("extracts cohesive AdminClient subcomponents and lazy-loads non-first-screen tabs", () => {
    const expectedAdminModules = [
      "components/admin/AdminSharedUi.tsx",
      "components/admin/AdminUsersTab.tsx",
      "components/admin/AdminDevicesTab.tsx",
      "components/admin/AdminInvitesTab.tsx",
      "components/admin/AdminPermissionsTab.tsx",
      "components/admin/AdminAuditTab.tsx",
      "components/admin/AdminSyncStatusTab.tsx",
      "components/admin/AdminSystemSettingsTab.tsx",
    ];

    for (const rel of expectedAdminModules) {
      const abs = resolve(WEB_SRC, rel);
      expect(existsSync(abs), `missing extracted module ${rel}`).toBe(true);
      expect(countLines(rel)).toBeGreaterThan(20);
    }

    const adminClient = readSrc("app/admin/AdminClient.tsx");
    expect(adminClient).toContain('import("@/components/admin/AdminDevicesTab")');
    expect(adminClient).toContain('import("@/components/admin/AdminInvitesTab")');
    expect(adminClient).toContain('import("@/components/admin/AdminPermissionsTab")');
    expect(adminClient).toContain('import("@/components/admin/AdminSyncStatusTab")');
    expect(adminClient).toContain('import("@/components/admin/AdminMetricsPanel")');
    expect(adminClient).toContain("flashTimerRef");
    expect(adminClient).toContain("AdminElevationGate");
  });

  it("extracts cohesive MemoryClient subcomponents and preserves exports, lazy splits, and clipboard guards", () => {
    const expectedMemoryModules = [
      "components/memory/memory-types.ts",
      "components/memory/MemoryHolographicInspector.tsx",
      "components/memory/MemoryRightWingHeader.tsx",
      "components/memory/MemoryTreeTab.tsx",
      "components/memory/MemoryEntityTab.tsx",
    ];

    for (const rel of expectedMemoryModules) {
      const abs = resolve(WEB_SRC, rel);
      expect(existsSync(abs), `missing extracted module ${rel}`).toBe(true);
      expect(countLines(rel)).toBeGreaterThan(20);

      // Ensure no bare unhandled clipboard writes exist in any extracted memory module
      const lines = readSrc(rel).split("\n");
      for (const line of lines) {
        if (line.includes("navigator.clipboard.writeText(")) {
          expect(line, `clipboard call in ${rel} must be wrapped with Promise.resolve`).toContain("Promise.resolve(");
        }
      }
    }

    const memoryClient = readSrc("app/memory/MemoryClient.tsx");
    expect(memoryClient).toContain("export { areMemoryTreesEqual, type MemoryTreeNode }");
    expect(memoryClient).toContain("export function clearMemoryClientCache");
    expect(memoryClient).toContain("registerAskCacheCleanup(clearMemoryClientCache)");
    expect(memoryClient).toContain("entitySelectSeqRef");
    expect(memoryClient).toContain('import("@/components/viewers/MarkdownViewer")');
    expect(memoryClient).toContain('import("@/components/memory/MemorySearch")');
    expect(memoryClient).toContain('import("@/components/memory/DreamingPanel")');
    expect(memoryClient).toContain('import("@/components/memory/MemoryGalaxy3D")');
  });

  it("preserves pure memory tree filtering, leaf counting, structural equality, and AdminRequestError semantics", () => {
    const sampleTree: MemoryTreeNode[] = [
      {
        id: "folder-rules",
        name: "rules",
        title: "工程铁律",
        category: "rules",
        tree_path: "/rules",
        is_folder: true,
        children: [
          {
            id: "leaf-1",
            name: "zero-regression",
            title: "零回归拆瘦",
            category: "rules",
            tree_path: "/rules/zero-regression",
            is_folder: false,
            key: "rule.zero_regression",
            content: "保持全部测试全绿并通过生产构建",
          },
          {
            id: "leaf-2",
            name: "apple-style",
            title: "苹果视觉质感",
            category: "rules",
            tree_path: "/rules/apple-style",
            is_folder: false,
            content: "禁用紫色装饰和渐变色",
          },
        ],
      },
    ];

    expect(countMemoryTreeLeaves(sampleTree[0]!)).toBe(2);
    expect(areMemoryTreesEqual(sampleTree, structuredClone(sampleTree))).toBe(true);

    const filteredByContent = filterMemoryTree(sampleTree, "生产构建");
    expect(filteredByContent).toHaveLength(1);
    expect(filteredByContent[0]!.children).toHaveLength(1);
    expect(filteredByContent[0]!.children![0]!.id).toBe("leaf-1");

    const filteredByKey = filterMemoryTree(sampleTree, "ZERO_REGRESSION");
    expect(filteredByKey[0]!.children?.map((c) => c.id)).toEqual(["leaf-1"]);

    expect(filterMemoryTree(sampleTree, "non-existent-token")).toEqual([]);
    expect(TYPE_COLORS.default).toBe("#6E6E73");
    expect(CATEGORY_COLORS.general).toBe("#6E6E73");

    const elevErr = new AdminRequestError(403, "Collector-exchanged tokens cannot access privileged endpoints");
    expect(elevErr.status).toBe(403);
    expect(elevErr.requiresElevation).toBe(true);

    const serverErr = new AdminRequestError(500, "Internal Server Error");
    expect(serverErr.status).toBe(500);
    expect(serverErr.requiresElevation).toBe(false);
  });
});
