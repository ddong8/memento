// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("@/lib/server-endpoint", () => ({
  getApiBase: () => "https://mem.example",
  authFetch: async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("/api/preview/ports")) return Response.json({ ports: [{ port: 5173, process: "node" }] });
    if (url.endsWith("/api/preview/session")) return Response.json({ token: "tok", url: "/api/preview/t/tok/" });
    return new Response("{}", { status: 404 });
  },
}));

import { isTrustedPreviewMessage, PreviewPanel } from "../src/components/ask/PreviewPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("preview panel", () => {
  it("lists the device's dev servers and opens one in a sandboxed frame through the relay", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<PreviewPanel deviceId="mini" isZh={true} />));
    expect(host.textContent).toContain("localhost:5173");
    const row = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("5173"))!;
    await act(async () => row.click());
    const frame = host.querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe("https://mem.example/api/preview/t/tok/");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(calls).toContain("POST https://mem.example/api/preview/session");
    act(() => root.unmount());
    host.remove();
  });

  it("rejects postMessage from untrusted origins or non-frame sources and accepts valid preview iframe messages", async () => {
    const onSendToAgent = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<PreviewPanel deviceId="mini" isZh={true} onSendToAgent={onSendToAgent} />));
    const row = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("5173"))!;
    await act(async () => row.click());

    const frame = host.querySelector("iframe")!;
    const frameWin = (frame.contentWindow ?? ({} as Window)) as Window;
    if (!frame.contentWindow) {
      Object.defineProperty(frame, "contentWindow", { configurable: true, value: frameWin });
    }
    const payload = {
      type: "memento:element-picked",
      selector: "#hero-btn",
      tag: "button",
      text: "Submit",
      html: '<button id="hero-btn">Submit</button>',
      styles: {},
      rect: { x: 10, y: 20, width: 100, height: 40 },
    };

    // 1. Third-party origin with null source must be rejected
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: payload, origin: "https://evil.example", source: null }));
    });
    expect(host.querySelector('[data-testid="preview-picked-card"]')).toBeNull();

    // 2. Third-party origin even if claiming frameWin as source must be rejected
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: payload, origin: "https://evil.example", source: frameWin }));
    });
    expect(host.querySelector('[data-testid="preview-picked-card"]')).toBeNull();

    // 3. Trusted origin with wrong source (parent window instead of iframe) must be rejected
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: payload, origin: "https://mem.example", source: window }));
    });
    expect(host.querySelector('[data-testid="preview-picked-card"]')).toBeNull();

    // 4. Opaque sandboxed origin ("null") from wrong source must be rejected
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: payload, origin: "null", source: null }));
    });
    expect(host.querySelector('[data-testid="preview-picked-card"]')).toBeNull();

    // 5. Expected preview origin strictly from frameWin is accepted
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: payload, origin: "https://mem.example", source: frameWin }));
    });
    const card = host.querySelector('[data-testid="preview-picked-card"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain("#hero-btn");

    act(() => root.unmount());
    host.remove();
  });

  it("validates origin and source combinations in isTrustedPreviewMessage", () => {
    const fakeFrame = {} as Window;
    const otherWin = {} as Window;
    const previewUrl = "https://mem.example/api/preview/t/tok/";
    const appOrigin = "https://app.example";

    expect(isTrustedPreviewMessage({ origin: "https://mem.example", source: fakeFrame }, fakeFrame, previewUrl, appOrigin)).toBe(true);
    expect(isTrustedPreviewMessage({ origin: "https://app.example", source: fakeFrame }, fakeFrame, previewUrl, appOrigin)).toBe(true);
    // Opaque sandboxed iframe (without allow-same-origin) posts origin "null" from fakeFrame
    expect(isTrustedPreviewMessage({ origin: "null", source: fakeFrame }, fakeFrame, previewUrl, appOrigin, "allow-scripts")).toBe(true);
    // If allow-same-origin were set, "null" origin is rejected
    expect(isTrustedPreviewMessage({ origin: "null", source: fakeFrame }, fakeFrame, previewUrl, appOrigin, "allow-scripts allow-same-origin")).toBe(false);
    // Third-party origin or mismatched/missing source is always rejected
    expect(isTrustedPreviewMessage({ origin: "https://attacker.test", source: fakeFrame }, fakeFrame, previewUrl, appOrigin)).toBe(false);
    expect(isTrustedPreviewMessage({ origin: "https://mem.example", source: otherWin }, fakeFrame, previewUrl, appOrigin)).toBe(false);
    expect(isTrustedPreviewMessage({ origin: "https://mem.example", source: null }, fakeFrame, previewUrl, appOrigin)).toBe(false);
    expect(isTrustedPreviewMessage({ origin: "", source: fakeFrame }, fakeFrame, previewUrl, appOrigin)).toBe(false);
  });
});
