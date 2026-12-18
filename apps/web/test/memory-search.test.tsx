// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import MemorySearch from "../src/components/memory/MemorySearch";

const fetchMatches = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ getApiBase: () => "", authFetch: fetchMatches }));
vi.mock("@/components/aurora/Icon", () => ({ Icon: () => null }));
vi.mock("@/components/viewers/MarkdownViewer", () => ({ default: ({ content }: { content: string }) => <span>{content}</span> }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: string }) => <a href={href}>{children}</a> }));

it("shows fast matches independently and ignores the older query after switching", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.createElement("div");
  const root = createRoot(el);
  let finish!: (res: Response) => void;
  const slow = new Promise<Response>(resolve => { finish = resolve; });
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  fetchMatches.mockResolvedValueOnce(json([{ id: "a", type: "entity", name: "第一条" }]))
    .mockReturnValueOnce(slow).mockResolvedValueOnce(new Response("busy", { status: 503 }))
    .mockResolvedValueOnce(json({ results: [{ id: "b", title: "第二条", snippet: "证据" }], semantic_used: true }));
  try {
    await act(async () => root.render(<MemorySearch onEntity={() => {}} />));
    const submit = async (value: string) => {
      const input = el.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    };
    await submit("first");
    expect(el.textContent).toContain("第一条");
    await submit("second");
    await act(async () => { finish(json({ results: [{ id: "old", title: "旧结果" }] })); });
    expect(el.textContent).not.toContain("旧结果");
    expect(el.textContent).toContain("图谱暂不可用");
    expect(el.textContent).toContain("第二条");
    expect(el.querySelector("a")?.getAttribute("href")).toBe("/documents/b#passage");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
