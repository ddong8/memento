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
    expect(text).toContain("Opus 5.5");
    // Divider belongs solely to `.ask-compose-row` (border-top); summary bar must not draw a second line.
    expect(rootEl.style.borderBottom).toBe("");
    await act(async () => rootEl.click());
    expect(toggle).toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("formats Antigravity/Gemini codenames cleanly on mobile and keeps project/model chips shrink-0", async () => {
    const props: AskConfigSummaryBarProps = {
      t: zh as AskConfigSummaryBarProps["t"],
      isZh: true,
      executionMode: "antigravity",
      selectedDevice: "dev-1",
      currentDev: { id: "1", name: "MacBook-Pro.local", device_id: "dev-1", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"],
      isCurrentDevOnline: true,
      selectedProjectId: "p1",
      selectedProjectTitle: "memento",
      projects: [],
      cwd: "/Users/me/dev/memento",
      selectedModel: "gemini-4-neon-xhigh",
      selectedEffort: "",
      permissionMode: "full",
      selectedSessionId: "",
      sessions: [],
      sessionPicked: false,
      displayConvTitle: "",
      activeConversationId: null,
      toggleConfigCollapsed: vi.fn(),
      setQuotaOpen: vi.fn(),
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<AskConfigSummaryBar {...props} />));
    const text = host.textContent || "";
    expect(text).toContain("Antigravity");
    expect(text).toContain("memento");
    expect(text).toContain("Neon XHigh");
    expect(text).not.toContain("4-neon-xhigh");
    const modeChip = host.querySelector('[data-testid="ask-mode-chip"]') as HTMLElement | null;
    expect(modeChip?.getAttribute("aria-label")).toBe("Antigravity");
    const modeLabel = modeChip?.querySelector("span.hidden.sm\\:inline");
    expect(modeLabel?.textContent).toBe("Antigravity");
    const strip = host.querySelector(".ask-summary-strip") as HTMLElement | null;
    expect(strip?.className).toContain("memento-scroll-fade-right");
    const projectChip = Array.from(host.querySelectorAll("span")).find(
      (el) => el.textContent === "memento" && el.className.includes("shrink-0"),
    );
    expect(projectChip).toBeDefined();
    const modelChip = Array.from(host.querySelectorAll("span")).find(
      (el) => el.textContent === "Neon XHigh" && el.className.includes("shrink-0"),
    );
    expect(modelChip).toBeDefined();
    act(() => root.unmount());
    host.remove();
  });
});
