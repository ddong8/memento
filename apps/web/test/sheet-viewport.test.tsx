// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CustomSelect } from "../src/components/ui/CustomSelect";
import { RemoteDirectoryPickerModal } from "../src/components/ask/RemoteDirectoryPickerModal";

vi.mock("@/lib/api-client", () => ({
  api: { listDeviceDirectories: async () => ({ ok: true, path: "/demo", entries: [] }) },
}));
vi.mock("@/components/aurora/Icon", () => ({ Icon: () => null }));

it("keeps landscape native selects and directory actions in the visible sheet viewport", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 844);
  vi.stubGlobal("innerHeight", 390);
  const viewport = Object.assign(new EventTarget(), { height: 390, offsetTop: 0 });
  vi.stubGlobal("visualViewport", viewport);
  document.documentElement.classList.add("memento-native-shell");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const choose = vi.fn();
  const sheet = () => document.querySelector<HTMLElement>(".memento-sheet-viewport")!;
  try {
    await act(async () => root.render(<CustomSelect value="" onChange={choose}
      options={[{ label: "High", value: "high" }]} />));
    await act(async () => host.querySelector("button")!.click());
    expect(sheet().querySelector("[data-sheet-panel] [role=option]")).toBeTruthy();
    viewport.height = 205;
    viewport.offsetTop = 15;
    viewport.dispatchEvent(new Event("resize"));
    expect(sheet().style.getPropertyValue("--sheet-bottom")).toBe("170px");
    expect(sheet().style.getPropertyValue("--sheet-top")).toBe("15px");
    await act(async () => sheet().querySelector<HTMLButtonElement>("[role=option]")!.click());
    expect(choose).toHaveBeenCalledWith("high");
    await act(async () => root.render(<RemoteDirectoryPickerModal open deviceId="test" deviceName="Mac"
      deviceOs="posix" isZh onClose={() => {}} onSelect={choose} />));
    expect(sheet().style.getPropertyValue("--sheet-bottom")).toBe("170px");
    viewport.height = 390;
    viewport.offsetTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
    expect(sheet().style.getPropertyValue("--sheet-bottom")).toBe("0px");
    const footer = sheet().querySelector(".directory-footer")!;
    expect(sheet().querySelector(".directory-body")!.contains(footer)).toBe(false);
    await act(async () => footer.querySelectorAll("button")[1].click());
    expect(choose).toHaveBeenCalledWith("/demo");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    document.documentElement.classList.remove("memento-native-shell");
    vi.unstubAllGlobals();
  }
});
