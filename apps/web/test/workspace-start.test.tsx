// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AskEmptyState, insertShortcut } from "../src/components/ask/AskEmptyState";
import { useI18n } from "../src/lib/i18n";

it("inserts an editable shortcut without losing or duplicating the draft", () => {
  expect(insertShortcut("", "check")).toBe("check");
  expect(insertShortcut(insertShortcut("draft", "check"), "check")).toBe("draft\ncheck");
});

it("offers the four actual localized prompts as keyboard-accessible buttons", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const pick = vi.fn();
  function Screen() {
    const { t: { ask } } = useI18n();
    return <form data-prompts={JSON.stringify([ask.sugGitStatus, ask.sugPorts, ask.sugDevices, ask.sugRecentSummary])}>
      <AskEmptyState onPick={pick} />
    </form>;
  }
  try {
    await act(async () => root.render(<Screen />));
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons).toHaveLength(4);
    const prompts = JSON.parse(host.querySelector("form")!.dataset.prompts!);
    buttons.forEach((button, index) => {
      expect(button.type).toBe("button");
      expect(button.textContent).toContain(prompts[index]);
      button.click();
      expect(pick).toHaveBeenNthCalledWith(index + 1, prompts[index]);
    });
    expect(pick).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
