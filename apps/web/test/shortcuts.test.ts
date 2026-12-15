import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ASK_SHORTCUTS, keyLabel } from "../src/components/ask/ShortcutsDialog";
import { resolveAskShortcut } from "../src/lib/ask/shortcuts";

describe("keyboard shortcuts on the AI 执事 page", () => {
  it("lists every shortcut the page handles, with the platform's modifier", () => {
    // each listed combination does something on the page (lib/ask/shortcuts.ts), for Cmd and Ctrl alike
    const able = { historyOpen: false, canStop: true, permissionModes: true };
    for (const s of ASK_SHORTCUTS) {
      const key = s.keys.filter((k) => k !== "Mod" && k !== "Shift").pop()!;
      for (const mac of [true, false]) {
        const action = resolveAskShortcut({ key, metaKey: mac, ctrlKey: !mac, shiftKey: s.keys.includes("Shift") }, able);
        expect(action, s.keys.join("+")).not.toBeNull();
      }
    }
    // and the page wires the actions up and guards overlays + IME
    const ask = fs.readFileSync(path.join(__dirname, "../src/app/ask/page.tsx"), "utf8");
    expect(ask).toContain("resolveAskShortcut(e, {");
    expect(ask).toContain("hasOpenOverlay");
    expect(ask).toContain("hasBlockingAskOverlay()");
    expect(ask).toContain("e.defaultPrevented || e.isComposing || e.keyCode === 229");
    expect(ask).toContain('setGitDiffInit({ tab: "terminal" })');
    expect(ask).toContain("permissionModes: supportsPermissionModes(executionModeRef.current)");
    expect(ASK_SHORTCUTS.length).toBeGreaterThanOrEqual(9);
    const stopItem = ASK_SHORTCUTS.find((s) => s.keys.includes("."));
    expect(stopItem?.zh).not.toContain("Esc");
    expect(stopItem?.en).not.toContain("Esc");
    expect(keyLabel("Mod", true)).toBe("⌘");
    expect(keyLabel("Mod", false)).toBe("Ctrl");
    expect(keyLabel("Shift", true)).toBe("⇧");
  });

  it("the code drawer opens on the tab asked for", () => {
    const drawer = fs.readFileSync(path.join(__dirname, "../src/components/ask/GitDiffDrawer.tsx"), "utf8");
    expect(drawer).toContain('setActiveTab(initialScope?.tab ?? "diff")');
  });
});
