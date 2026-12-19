// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { listAskRunsMock } = vi.hoisted(() => ({
  listAskRunsMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/ask",
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listAskRuns: (...args: unknown[]) => listAskRunsMock(...args),
      cancelAskRun: vi.fn(async () => ({})),
      getDevices: vi.fn(async () => []),
      getDevicesFresh: vi.fn(async () => []),
      listAskConversations: vi.fn(async () => []),
      getRecentActiveConversation: vi.fn(async () => null),
      listProjects: vi.fn(async () => []),
      getMediaUploadConfig: vi.fn(async () => ({ max_attachment_mb: 500 })),
    },
  };
});

vi.mock("@/lib/live-events", () => ({
  onLiveEvent: () => () => {},
  onLiveStatus: () => () => {},
  useLiveConnected: () => true,
  isLiveConnected: () => true,
}));
vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1" }, token: "tok" }),
}));
vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({ isPluginReady: () => false, getPlugin: () => null }),
}));
vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), skin: "aurora" }),
}));
vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));
vi.mock("@/lib/desktop", () => ({ desktop: () => null }));
vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
  sendLocalNotification: vi.fn(),
}));

import {
  formatLiveActivityProgressStep,
  formatLiveActivityTaskEvent,
  formatLiveActivityToolStep,
  postNativeLiveActivityBridge,
  resolveLiveActivityEngine,
  sanitizeLiveActivityStep,
} from "../src/lib/ask/live-activity";
import { clearAllAskCaches } from "../src/lib/ask/cache";
import AskPage from "../src/app/ask/page";
import ActiveRunsMonitor from "../src/components/agent/ActiveRunsMonitor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("live-activity helpers", () => {
  beforeEach(() => {
    clearAllAskCaches();
    window.history.replaceState(null, "", "/ask");
    listAskRunsMock.mockReset().mockResolvedValue([]);
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    });
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).ReactNativeWebView;
    clearAllAskCaches();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rewrites completion words for non-terminal updates while preserving terminal steps", () => {
    expect(
      sanitizeLiveActivityStep("后台任务持续执行中，完成后将自动继续", "executing", "update"),
    ).toBe("后台任务持续执行中，就绪后将自动继续");
    expect(sanitizeLiveActivityStep("子任务已完成，准备下一步", "background", "update")).toBe(
      "子任务已就绪，准备下一步",
    );
    expect(sanitizeLiveActivityStep("步骤已结束，等待唤醒", "running", "update")).toBe(
      "步骤收尾中，等待唤醒",
    );
    expect(sanitizeLiveActivityStep("旧步骤已停止", "running", "update")).toBe("旧步骤暂停中");

    // Terminal updates preserve completion wording verbatim
    expect(sanitizeLiveActivityStep("任务完成", "done", "end")).toBe("任务完成");
    expect(sanitizeLiveActivityStep("已停止", "cancelled", "end")).toBe("已停止");
    expect(sanitizeLiveActivityStep("任务已完成", "done", "update")).toBe("任务已完成");
  });

  it("never echoes raw run_on_device prompt into currentStep", () => {
    const step = formatLiveActivityToolStep("run_on_device", {
      prompt: "检查视频合成是否完成了，没完成就继续",
    });
    expect(step).toBe("正在设备上执行智能体任务...");
    expect(step).not.toContain("完成");

    const cmdStep = formatLiveActivityToolStep("run_on_device", {
      command: "python check.py --wait-until 完成",
    });
    expect(cmdStep).toContain("设备命令:");
    expect(cmdStep).not.toContain("完成");
  });

  it("formats background, subagent, and tool task events cleanly without completion triggers", () => {
    expect(formatLiveActivityProgressStep("running")).toBe("设备任务执行中...");
    expect(formatLiveActivityProgressStep("queued")).toBe("任务排队中...");
    const prog = formatLiveActivityProgressStep("正在等待 2 个后台任务完成...");
    expect(prog).not.toContain("完成");

    const bgStart = formatLiveActivityTaskEvent({
      kind: "background",
      tasks: [{ id: "task-1", description: "ffmpeg 超分完成后汇总" }],
    });
    expect(bgStart?.status).toBe("background");
    expect(bgStart?.currentStep).toContain("后台运行中（1个）");
    expect(bgStart?.currentStep).not.toContain("完成");

    const bgEnd = formatLiveActivityTaskEvent({
      kind: "background",
      tasks: [],
    });
    expect(bgEnd?.status).toBe("thinking");
    expect(bgEnd?.currentStep).toBe("后台结果已返回，继续推理中...");

    const bgTool = formatLiveActivityTaskEvent({
      kind: "tool",
      status: "background",
      name: "run_command",
      detail: "等待构建完成",
    });
    expect(bgTool?.status).toBe("background");
    expect(bgTool?.currentStep).not.toContain("完成");

    const sub = formatLiveActivityTaskEvent({
      kind: "subagent",
      status: "running",
      name: "完成后核对器",
    });
    expect(sub?.status).toBe("executing");
    expect(sub?.currentStep).not.toContain("完成");
  });

  it("never sends a bogus done end from ask page effect cleanup", async () => {
    // 1) Mount real AskPage with ReactNativeWebView bridge, verify __memento_stop_task registration & unmount cleanup
    const sent: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).ReactNativeWebView = {
      postMessage: (m: string) => {
        try {
          sent.push(JSON.parse(m) as Record<string, unknown>);
        } catch (err) {
          void err;
        }
      },
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(AskPage));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(typeof (window as unknown as { __memento_stop_task?: unknown }).__memento_stop_task).toBe("function");

      sent.length = 0;
      await act(async () => {
        root.unmount();
      });
      expect((window as unknown as { __memento_stop_task?: unknown }).__memento_stop_task).toBeUndefined();
      // Effect cleanup must NEVER send a bogus done/任务完成 live_activity end event
      expect(sent.some((msg) => msg.type === "live_activity" && (msg.status === "done" || msg.currentStep === "任务完成"))).toBe(false);
    } finally {
      host.remove();
    }

    // 2) Cross-platform native Swift / Expo plugin static guard (outside JS runtime)
    const repoRoot = path.resolve(__dirname, "../../..");
    const swiftFiles = [
      "apps/mobile/targets/MementoLiveActivity/MementoLiveActivity.swift",
      "apps/mobile/plugins/withLiveActivity.js",
    ];
    for (const rel of swiftFiles) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(content).not.toContain('currentStep.contains("完成")');
    }
    const generatedAppDelegate = path.join(repoRoot, "apps/mobile/ios/Memento/AppDelegate.swift");
    if (fs.existsSync(generatedAppDelegate)) {
      const content = fs.readFileSync(generatedAppDelegate, "utf8");
      expect(content).not.toContain('currentStep.contains("完成")');
    }
  });

  it("normalizes engine labels identically across raw modes, models, and canonical labels", () => {
    expect(resolveLiveActivityEngine("antigravity")).toBe("AGY");
    expect(resolveLiveActivityEngine("AGY")).toBe("AGY");
    expect(resolveLiveActivityEngine("claude")).toBe("Claude");
    expect(resolveLiveActivityEngine("codex")).toBe("Codex");
    expect(resolveLiveActivityEngine("workbuddy")).toBe("WB");
    expect(resolveLiveActivityEngine("WB")).toBe("WB");
    expect(resolveLiveActivityEngine("gemini")).toBe("Gemini");
    expect(resolveLiveActivityEngine("ai", "gemini-2.5-pro")).toBe("AGY");
    expect(resolveLiveActivityEngine("ai", "claude-sonnet-4")).toBe("Claude");
    expect(resolveLiveActivityEngine("", "")).toBe("AI");
  });

  it("posts sanitized normalized Live Activity messages via ReactNativeWebView bridge and syncs active runs globally", async () => {
    const sent: string[] = [];
    (window as unknown as Record<string, unknown>).ReactNativeWebView = {
      postMessage: (m: string) => sent.push(m),
    };

    const ok = postNativeLiveActivityBridge({
      action: "start",
      conversationId: "conv-island-1",
      title: "测试任务",
      executionMode: "antigravity",
      deviceName: "Mac",
      status: "running",
      currentStep: "等待构建完成...",
      stepCount: 2,
      startedAtEpoch: 1797184922,
    });
    expect(ok).toBe(true);
    expect(sent).toHaveLength(1);
    const parsed = JSON.parse(sent[0]!) as Record<string, unknown>;
    expect(parsed.type).toBe("live_activity");
    expect(parsed.action).toBe("start");
    expect(parsed.engine).toBe("AGY");
    expect(String(parsed.currentStep)).not.toContain("完成");

    // Mount ActiveRunsMonitor with an active run -> globally syncs normalized live_activity over ReactNativeWebView
    sent.length = 0;
    listAskRunsMock.mockResolvedValue([
      {
        conversation_id: "conv-global-1",
        title: "全局活跃任务",
        question: "排查问题完成后汇报",
        execution_mode: "claude",
        device_name: "Mac-mini",
        started_at: Math.floor(Date.now() / 1000) - 10,
        elapsed_seconds: 10,
        done: false,
        cancelled: false,
        failed: false,
      },
    ]);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(ActiveRunsMonitor));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const liveMsgs = sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .filter((m) => m.type === "live_activity");
      expect(liveMsgs.length).toBeGreaterThanOrEqual(1);
      expect(liveMsgs[0]!.conversationId).toBe("conv-global-1");
      expect(liveMsgs[0]!.engine).toBe("Claude");
      expect(String(liveMsgs[0]!.currentStep || "")).not.toContain("完成");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
