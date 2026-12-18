// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import DocumentPage from "../src/app/documents/[id]/page";

const load = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ api: { getDocument: load } }));
vi.mock("next/navigation", () => ({ useParams: () => ({id:"a"}), useRouter: () => ({}) }));
vi.mock("@/lib/i18n", () => ({useI18n: () => ({locale:"zh-CN", t:{loading:"加载中"}})}));
vi.mock("@/components/BacklinksPanel", () => ({ default: () => null }));
vi.mock("@/components/viewers/MediaPreview", () => ({}));
vi.mock("@/components/viewers/MarkdownViewer", () => ({default: () => null}));
vi.mock("@/components/viewers/ConfigViewer", () => ({default: () => null}));

it("offers retry after network errors and stops loading on a missing document", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.createElement("div");
  const root = createRoot(el);
  load.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("API 404: Not Found"));
  try {
    await act(async () => root.render(<DocumentPage />));
    expect(el.textContent).toContain("重新加载");
    await act(async () => el.querySelectorAll("button")[1].click());
    expect(el.textContent).toContain("原文已不可用");
    expect(el.textContent).not.toContain("加载中");
    expect(load.mock.calls[0][1].aborted).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
