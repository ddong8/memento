// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mermaidInitializeMock, mermaidRenderMock } = vi.hoisted(() => ({
  mermaidInitializeMock: vi.fn(),
  mermaidRenderMock: vi.fn(async () => ({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>' })),
}));

const nowSec = Math.floor(Date.now() / 1000);
const runs = [
  {
    conversation_id: "c-mob-1",
    title: "超长标题测试超长标题测试超长标题测试",
    question: "在 375px 窄屏上不能横向溢出",
    device_name: "haixing-mac",
    started_at: nowSec - 125,
    elapsed_seconds: 125,
    done: false,
    cancelled: false,
    failed: false,
  },
];

vi.mock("mermaid", () => ({
  default: {
    initialize: mermaidInitializeMock,
    render: mermaidRenderMock,
  },
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/memory",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api-client", () => ({
  api: { listAskRuns: vi.fn(async () => runs), cancelAskRun: vi.fn() },
  forgetRunStatus: vi.fn(),
}));
vi.mock("@/lib/sidebar-context", () => ({ useSidebar: () => ({ collapsed: false }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u" }, token: "t" }) }));
vi.mock("@/lib/native-notify", () => ({ sendLocalNotification: vi.fn(), triggerHapticFeedback: vi.fn() }));
vi.mock("@/lib/live-events", () => ({ onLiveEvent: () => () => {}, onLiveStatus: () => () => {}, useLiveConnected: () => true }));
vi.mock("@/lib/theme-context", () => ({ useTheme: () => ({ theme: "light", skin: "aurora" }) }));

import ActiveRunsMonitor from "../src/components/agent/ActiveRunsMonitor";
import { MermaidBlock } from "../src/components/viewers/MermaidBlock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("mobile 375px layout & overflow guard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mermaidInitializeMock.mockClear();
    mermaidRenderMock.mockClear();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("ActiveRunsMonitor stays compact and opaque on 375px iPhone SE viewport", async () => {
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });
    await act(async () => {
      root.render(<ActiveRunsMonitor />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    const chip = container.querySelector('[data-testid="active-runs-chip"]') as HTMLElement | null;
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toContain("智能体运行中");
    expect(chip!.getAttribute("style") || "").toContain("var(--aurora-surface-solid)");
  });

  it("MermaidBlock enforces strict securityLevel to block XSS regressions", async () => {
    await act(async () => {
      root.render(<MermaidBlock code={"graph TD;\n  A-->B;"} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mermaidInitializeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: "strict",
      }),
    );
    expect(mermaidRenderMock).toHaveBeenCalledTimes(1);
  });
});
