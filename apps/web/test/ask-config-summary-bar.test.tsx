// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { AskConfigSummaryBar, formatCompactDeviceName, type AskConfigSummaryBarProps } from "../src/components/ask/AskConfigSummaryBar";
import zh from "../src/lib/i18n/zh-CN";

// Split out of the 7300-line ask page (2026-12-03): renders on its own, says what's set, opens the settings
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ask settings summary bar", () => {
  it("shows the device and model, and a click opens the settings", async () => {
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
    expect(text).toContain("Mac mini");
    expect(text).toContain("Opus 5.5");
    expect(host.querySelector('[data-testid="ask-device-chip"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="ask-mode-chip"]')).toBeNull();
    // Divider belongs solely to `.ask-compose-row` (border-top); summary bar must not draw a second line.
    expect(rootEl.style.borderBottom).toBe("");
    await act(async () => rootEl.click());
    expect(toggle).toHaveBeenCalled();
    act(() => root.unmount());
    host.remove();
  });

  it("leads with the device chip instead of duplicating the top-bar agent icon and formats Mac names cleanly", async () => {
    const toggle = vi.fn();
    const props: AskConfigSummaryBarProps = {
      t: zh as AskConfigSummaryBarProps["t"],
      isZh: true,
      executionMode: "antigravity",
      selectedDevice: "dev-1",
      currentDev: { id: "1", name: "donghaixingdeMacBook-Pro.local (Darwin)", device_id: "dev-1", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"],
      devices: [
        { id: "1", name: "donghaixingdeMacBook-Pro.local (Darwin)", device_id: "dev-1", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"] & {},
        { id: "2", name: "haixingdeMac-mini.local (Darwin)", device_id: "dev-2", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"] & {},
        { id: "3", name: "DESKTOP-KR9IPP4 (Windows)", device_id: "dev-3", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"] & {},
        { id: "4", name: "vps3 (Linux)", device_id: "dev-4", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"] & {},
      ],
      isCurrentDevOnline: true,
      selectedProjectId: "p1",
      selectedProjectTitle: "filmkit",
      projects: [],
      cwd: "/Users/me/dev/filmkit",
      selectedModel: "gemini-4-neon-xhigh",
      selectedEffort: "",
      permissionMode: "full",
      selectedSessionId: "",
      sessions: [],
      sessionPicked: false,
      displayConvTitle: "",
      activeConversationId: null,
      toggleConfigCollapsed: toggle,
      setQuotaOpen: vi.fn(),
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<AskConfigSummaryBar {...props} />));
    const text = host.textContent || "";
    expect(text).toContain("MacBook Pro");
    expect(text).not.toContain("Antigravity");
    expect(text).toContain("filmkit");
    expect(text).toContain("Neon XHigh");
    expect(text).not.toContain("4-neon-xhigh");
    const deviceChip = host.querySelector('[data-testid="ask-device-chip"]') as HTMLElement | null;
    expect(deviceChip).not.toBeNull();
    expect(deviceChip?.textContent).toBe("MacBook Pro");
    expect(deviceChip?.getAttribute("aria-label")).toContain("donghaixing MacBook Pro");
    // Device chip must remain visible on mobile (no hidden sm:inline hiding the device name)
    expect(deviceChip?.querySelector(".hidden.sm\\:inline")).toBeNull();
    expect(host.querySelector('[data-testid="ask-mode-chip"]')).toBeNull();
    const strip = host.querySelector(".ask-summary-strip") as HTMLElement | null;
    expect(strip?.className).toContain("memento-scroll-fade-right");
    const projectChip = Array.from(host.querySelectorAll("span")).find(
      (el) => el.textContent === "filmkit" && el.className.includes("shrink-0"),
    );
    expect(projectChip).toBeDefined();
    const modelChip = Array.from(host.querySelectorAll("span")).find(
      (el) => el.textContent === "Neon XHigh" && el.className.includes("shrink-0"),
    );
    expect(modelChip).toBeDefined();
    await act(async () => deviceChip?.click());
    expect(toggle).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    host.remove();
  });

  it("formats special modes, offline states, and preserves Mac owner prefixes on same-model collision", () => {
    expect(formatCompactDeviceName({ selectedDevice: "auto", isCurrentDevOnline: true, isZh: true }).label).toBe("自动");
    expect(formatCompactDeviceName({ selectedDevice: "ask_only", isCurrentDevOnline: true, isZh: true }).label).toBe("仅查记忆");
    expect(
      formatCompactDeviceName({
        selectedDevice: "d1",
        currentDev: { id: "1", name: "vps3 (Linux)", device_id: "d1", online: false, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"],
        isCurrentDevOnline: false,
        isZh: true,
      }).label,
    ).toBe("vps3 (离线)");

    const colliding = [
      { id: "1", name: "alicedeMacBook-Pro.local (Darwin)", device_id: "d1", online: true, last_heartbeat: null },
      { id: "2", name: "bobdeMacBook-Pro.local (Darwin)", device_id: "d2", online: true, last_heartbeat: null },
    ] as NonNullable<AskConfigSummaryBarProps["devices"]>;
    expect(
      formatCompactDeviceName({
        selectedDevice: "d1",
        currentDev: colliding[0],
        devices: colliding,
        isCurrentDevOnline: true,
        isZh: true,
      }).label,
    ).toBe("alice MacBook Pro");
  });
});
