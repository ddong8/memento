// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { AskConfigSummaryBar, type AskConfigSummaryBarProps } from "../src/components/ask/AskConfigSummaryBar";
import zh from "../src/lib/i18n/zh-CN";

// Split out of the 7300-line ask page (2026-12-03): renders on its own, says what's set, opens the settings
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ask settings summary bar", () => {
  it("shows the agent, device and model, and a click opens the settings", async () => {
    const toggle = vi.fn();
    const props: AskConfigSummaryBarProps = {
      t: zh as AskConfigSummaryBarProps["t"],
      isZh: true,
      executionMode: "claude",
      selectedDevice: "dev-1",
      currentDev: { id: "1", name: "haixingdeMac-mini.local (Darwin)", device_id: "dev-1", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"],
      isCurrentDevOnline: true,
      selectedProjectId: "",
      selectedProjectTitle: "",
      projects: [],
      cwd: "",
      selectedModel: "claude-opus-5-5",
      selectedEffort: "",
      permissionMode: "full",
      selectedSessionId: "",
      sessions: [],
      sessionPicked: false,
      displayConvTitle: "",
      activeConversationId: null,
      getModeQuotaSummary: () => ({ label: "43%", percent: 43 }),
      toggleConfigCollapsed: toggle,
      setQuotaOpen: vi.fn(),
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<AskConfigSummaryBar {...props} />));
    const rootEl = host.firstElementChild as HTMLElement;
    const text = host.textContent || "";
    expect(text).toContain("Claude Code");
    expect(text).toContain("opus-5-5");
    // Divider belongs solely to `.ask-compose-row` (border-top); summary bar must not draw a second line.
    expect(rootEl.style.borderBottom).toBe("");
    await act(async () => rootEl.click());
    expect(toggle).toHaveBeenCalled();
    act(() => root.unmount());
  });
});
