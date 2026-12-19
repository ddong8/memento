import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEDIA_UPLOAD_CONFIG,
  adminApi,
  api,
  askApi,
  authApi,
  devicesApi,
  forgetRunStatus,
  getAdminMetrics,
  getApiBase,
  gitApi,
  invalidateApiCache,
  mediaApi,
  memoryApi,
  plansApi,
  projectsApi,
  seedApiEtagCache,
} from "../src/lib/api-client";
import {
  buildAllAskModeOptions,
  buildAskStreamPayload,
  buildOptimisticSendTurns,
  matchProjectTarget,
  resolveLiveActivityMeta,
} from "../src/lib/ask/page-actions";
import { resolveLiveActivityEngine } from "../src/lib/ask/live-activity";

describe("P1 api-client domain split & barrel backwards compatibility", () => {
  it("re-exports every domain module method onto the unified api facade", () => {
    const domainModules = [
      authApi,
      devicesApi,
      askApi,
      gitApi,
      memoryApi,
      projectsApi,
      plansApi,
      mediaApi,
      adminApi,
    ];
    for (const mod of domainModules) {
      for (const key of Object.keys(mod)) {
        expect(typeof (api as Record<string, unknown>)[key], `api.${key} missing`).toBe("function");
      }
    }
    expect(typeof getApiBase).toBe("function");
    expect(typeof seedApiEtagCache).toBe("function");
    expect(typeof invalidateApiCache).toBe("function");
    expect(typeof forgetRunStatus).toBe("function");
    expect(typeof getAdminMetrics).toBe("function");
    expect(DEFAULT_MEDIA_UPLOAD_CONFIG.max_attachment_mb).toBe(500);
  });
});

describe("P1 ask/page-actions extracted pure helpers", () => {
  it("builds optimistic turns while filtering out prior error turns", () => {
    const { staticList, initialTurns, activeTurn } = buildOptimisticSendTurns({
      existingTurns: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "failed", error: true },
      ],
      question: "q2",
      images: ["data:image/png;base64,a"],
      attachments: [],
      selectedModel: "claude-sonnet-4-6",
      executionMode: "claude",
      nowIso: "2026-12-19T00:00:00.000Z",
    });

    expect(staticList).toHaveLength(2);
    expect(staticList[1]).toMatchObject({ role: "user", content: "q2", images: ["data:image/png;base64,a"] });
    expect(initialTurns).toHaveLength(3);
    expect(activeTurn).toMatchObject({
      role: "assistant",
      content: "",
      model: "claude-sonnet-4-6",
      execution_mode: "claude",
    });
  });

  it("matches project targets by title, slug suffix, or current id", () => {
    const projects = [
      { id: "p1", title: "memento", slug: "org/memento", source_path: "/dev/memento" },
      { id: "p2", title: "filmkit", slug: "org/filmkit", source_path: "/dev/filmkit" },
    ] as Parameters<typeof matchProjectTarget>[0];

    expect(matchProjectTarget(projects, "", "FILMKIT", [])?.id).toBe("p2");
    expect(matchProjectTarget(projects, "p1", undefined, [])?.id).toBe("p1");
    expect(matchProjectTarget(projects, "missing", undefined, [])).toBeUndefined();
  });

  it("resolves live activity metadata and stream payload cleanly", () => {
    const meta = resolveLiveActivityMeta({
      cid: "conv-1",
      conversations: [
        {
          id: "conv-1",
          title: "Fallback title",
          created_at: null,
          updated_at: null,
          device_id: "mac-1",
          message_count: 2,
          config: { execution_mode: "claude", model: "claude-opus-4-6" },
        },
      ],
      lastSentQuestion: "  帮我优化   聊天列表性能  ",
      executionMode: "claude",
      selectedDevice: "mac-1",
      resolveEngine: resolveLiveActivityEngine,
    });
    expect(meta).toEqual({
      title: "帮我优化 聊天列表性能",
      engine: "Claude",
      deviceName: "远程设备",
    });

    const modes = buildAllAskModeOptions({}, [], "claude");
    expect(modes.map((m) => m.id)).toContain("claude");
    expect(modes.map((m) => m.id)).toContain("shell");

    const payload = buildAskStreamPayload({
      question: "hello",
      images: [],
      attachments: [],
      activeConversationId: "conv-1",
      history: [],
      selectedDevice: "mac-1",
      cwd: " /repo ",
      executionMode: "claude",
      selectedModel: "claude-sonnet-4-6",
      selectedEffort: "high",
      permissionMode: "auto_edits",
      effectiveSessionId: "sess-1",
      selectedProjectId: "p1",
      worktreeMode: true,
      codeDevice: "win-1",
    });
    expect(payload.cwd).toBe("/repo");
    expect(payload.worktree).toBe(true);
    expect(payload.source_device_id).toBe("win-1");
    expect(payload.permission_mode).toBe("auto_edits");
  });
});

describe("P1 globals.css hygiene guard", () => {
  it("keeps !important declarations strictly bounded after cascade cleanup", () => {
    const css = readFileSync(join(__dirname, "../src/app/globals.css"), "utf8");
    const count = (css.match(/!important/g) || []).length;
    expect(count).toBeLessThanOrEqual(25);
    expect(css).toContain("prefers-reduced-motion: reduce");
    expect(css).toContain("font-size: 16px !important;");
    expect(css).toContain("container-name: askpane;");
    expect(css).toContain("container-name: askbar;");
  });
});
