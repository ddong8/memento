// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createMcpTokenMock, importExternalChatsMock, getApiBaseMock } = vi.hoisted(() => ({
  createMcpTokenMock: vi.fn(),
  importExternalChatsMock: vi.fn(),
  getApiBaseMock: vi.fn(() => "https://mem.ihasy.com/"),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    getApiBase: getApiBaseMock,
    api: {
      ...actual.api,
      createMcpToken: createMcpTokenMock,
      importExternalChats: importExternalChatsMock,
    },
  };
});

import "../src/lib/i18n/zh-CN";
import { I18nContext } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import { BRAND_COLORS, BrandMark } from "../src/components/aurora/BrandMark";
import { RemoteMcpCard, computeRemoteMcpUrl } from "../src/components/collector/RemoteMcpCard";
import { ChatExportImportCard } from "../src/components/profile/ChatExportImportCard";
import { authApi } from "../src/lib/api/auth";
import { mcpSnippets } from "../src/lib/desktop";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let clipboardWriteMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  getApiBaseMock.mockReturnValue("https://mem.ihasy.com/");
  createMcpTokenMock.mockReset();
  importExternalChatsMock.mockReset();
  clipboardWriteMock = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: clipboardWriteMock },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function renderCard(node: React.ReactNode, locale: "zh-CN" | "en-US" = "zh-CN") {
  return act(async () => {
    root.render(
      <I18nContext.Provider
        value={{
          locale,
          t: locales[locale].translations,
          setLocale: vi.fn(),
        }}
      >
        {node}
      </I18nContext.Provider>,
    );
  });
}

describe("RemoteMcpCard", () => {
  it("computes clean Remote MCP URL, copies it, and switches across Claude / ChatGPT / Gemini / Token tabs", async () => {
    expect(computeRemoteMcpUrl("https://mem.ihasy.com///")).toBe("https://mem.ihasy.com/mcp");

    await renderCard(<RemoteMcpCard />);

    const urlNode = host.querySelector('[data-testid="remote-mcp-url"]');
    expect(urlNode?.textContent).toBe("https://mem.ihasy.com/mcp");

    // Copy URL button
    const copyUrlBtn = host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-copy-url"]');
    expect(copyUrlBtn).not.toBeNull();
    await act(async () => {
      copyUrlBtn!.click();
    });
    expect(clipboardWriteMock).toHaveBeenCalledWith("https://mem.ihasy.com/mcp");
    expect(copyUrlBtn!.textContent).toContain("已复制");

    // Default tab is Claude
    expect(host.querySelector('[data-testid="remote-mcp-panel-claude"]')?.textContent).toContain(
      "Claude Desktop",
    );

    // Switch to ChatGPT
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-tab-chatgpt"]')?.click();
    });
    expect(host.querySelector('[data-testid="remote-mcp-panel-chatgpt"]')?.textContent).toContain(
      "开发者模式",
    );

    // Switch to Gemini
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-tab-gemini"]')?.click();
    });
    expect(host.querySelector('[data-testid="remote-mcp-panel-gemini"]')?.textContent).toContain(
      "已连接应用",
    );

    // Switch to Personal Token
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-tab-token"]')?.click();
    });
    expect(host.querySelector('[data-testid="remote-mcp-panel-token"]')).not.toBeNull();
  });

  it("generates a scoped Bearer token, copies it, and handles API errors cleanly", async () => {
    createMcpTokenMock.mockResolvedValueOnce({
      access_token: "mcp_tok_secret_123456",
      token_type: "bearer",
      scope: "mcp:memory",
      expires_in: 86400 * 90,
    });

    await renderCard(<RemoteMcpCard />);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-tab-token"]')?.click();
    });

    // Pick memory-only scope
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-scope-mcp:memory"]')?.click();
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-generate-token"]')?.click();
    });

    expect(createMcpTokenMock).toHaveBeenCalledWith("mcp:memory");
    expect(host.querySelector('[data-testid="remote-mcp-token-value"]')?.textContent).toBe(
      "mcp_tok_secret_123456",
    );
    expect(host.querySelector('[data-testid="remote-mcp-token-box"]')?.textContent).toContain(
      "仅展示一次",
    );

    // Copy generated token
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-copy-token"]')?.click();
    });
    expect(clipboardWriteMock).toHaveBeenCalledWith("mcp_tok_secret_123456");

    // Error state
    createMcpTokenMock.mockRejectedValueOnce(new Error("token quota exceeded"));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-generate-token"]')?.click();
    });
    expect(host.querySelector('[data-testid="remote-mcp-token-error"]')?.textContent).toContain(
      "token quota exceeded",
    );
  });
});

describe("ChatExportImportCard", () => {
  it("selects source, uploads file via api.importExternalChats, and renders structured counts & quick links", async () => {
    importExternalChatsMock.mockResolvedValueOnce({
      ok: true,
      detected_source: "claude",
      imported: 14,
      updated: 3,
      skipped: 5,
      messages: 248,
      warnings: ["1 conversation had empty turns and was skipped"],
    });

    await renderCard(<ChatExportImportCard />);

    // Select Claude source pill
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-import-source-claude"]')?.click();
    });

    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-import-file-input"]');
    expect(input).not.toBeNull();
    expect(input?.accept).toBe(".zip,.json,.html");

    const exportFile = new File(['{"conversations":[]}'], "claude-export.json", {
      type: "application/json",
    });
    Object.defineProperty(input!, "files", {
      value: [exportFile],
      configurable: true,
    });
    await act(async () => {
      input!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(host.querySelector('[data-testid="chat-import-selected-file"]')?.textContent).toContain(
      "claude-export.json",
    );

    const submitBtn = host.querySelector<HTMLButtonElement>('[data-testid="chat-import-submit"]');
    expect(submitBtn?.disabled).toBe(false);

    await act(async () => {
      submitBtn!.click();
    });

    expect(importExternalChatsMock).toHaveBeenCalledWith(exportFile, "claude");
    expect(host.querySelector('[data-testid="chat-import-detected-source"]')?.textContent).toContain(
      "Claude",
    );
    expect(host.querySelector('[data-testid="chat-import-stat-imported"]')?.textContent).toContain("14");
    expect(host.querySelector('[data-testid="chat-import-stat-updated"]')?.textContent).toContain("3");
    expect(host.querySelector('[data-testid="chat-import-stat-skipped"]')?.textContent).toContain("5");
    expect(host.querySelector('[data-testid="chat-import-stat-messages"]')?.textContent).toContain("248");
    expect(host.querySelector('[data-testid="chat-import-warnings"]')?.textContent).toContain(
      "empty turns",
    );
    expect(host.querySelector('a[href="/search"]')).not.toBeNull();
    expect(host.querySelector('a[href="/daily"]')).not.toBeNull();
  });

  it("displays an error alert when chat import fails", async () => {
    importExternalChatsMock.mockRejectedValueOnce(new Error("Unsupported archive format"));

    await renderCard(<ChatExportImportCard />, "en-US");

    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-import-file-input"]')!;
    const badFile = new File(["oops"], "broken.zip", { type: "application/zip" });
    Object.defineProperty(input, "files", { value: [badFile], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-import-submit"]')?.click();
    });

    expect(importExternalChatsMock).toHaveBeenCalledWith(badFile, "auto");
    expect(host.querySelector('[data-testid="chat-import-error"]')?.textContent).toContain(
      "Unsupported archive format",
    );
  });
});

describe("BrandMark & desktop mcpSnippets extensions", () => {
  it("renders claude_desktop, claude_web, gemini_app, gemini_cli, chatgpt, and external_chat without throwing", () => {
    const ids = [
      "claude_desktop",
      "claude_web",
      "gemini_app",
      "gemini_cli",
      "chatgpt",
      "external_chat",
    ] as const;

    for (const id of ids) {
      expect(BRAND_COLORS[id], `missing BRAND_COLORS[${id}]`).toBeTruthy();
      const html = renderToString(React.createElement(BrandMark, { id, size: 18, colored: true }));
      expect(html).toContain("<svg");
      expect(html).toContain(BRAND_COLORS[id]);
    }
  });

  it("keeps mcpSnippets backward-compatible while exposing claudeDesktop and geminiCli", () => {
    const snippets = mcpSnippets({
      command: "/usr/local/bin/node",
      args: ["/app/mcp.js"],
      env: { MEMENTO_URL: "https://mem.ihasy.com" },
    });
    expect(snippets.claude).toContain("claude mcp add memento-memory");
    expect(snippets.codex).toContain("[mcp_servers.memento-memory]");
    expect(snippets.json).toContain('"memento-memory"');
    expect(snippets.claudeDesktop).toBe(snippets.json);
    expect(snippets.geminiCli).toBe(snippets.json);
  });

  it("authApi.createMcpToken and authApi.importExternalChats send expected requests and FormData", async () => {
    const origFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    localStorage.setItem("dr_token", "jwt_test_token");
    try {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "mcp_tok_abc", scope: "mcp:full" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const tokenRes = await authApi.createMcpToken("mcp:full");
      expect(tokenRes.access_token).toBe("mcp_tok_abc");
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/auth\/mcp-token$/),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ scope: "mcp:full" }),
        }),
      );

      // importExternalChats with "auto" omits source field from FormData
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, source: "chatgpt", imported: 2, updated: 0, skipped: 1, messages: 12 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const file = new File(["[]"], "conversations.json", { type: "application/json" });
      const autoRes = await authApi.importExternalChats(file, "auto");
      expect(autoRes.imported).toBe(2);
      const [, autoInit] = fetchMock.mock.calls[1] as [string, RequestInit];
      const autoForm = autoInit.body as FormData;
      expect(autoForm.get("file")).toBe(file);
      expect(autoForm.get("source")).toBeNull();

      // importExternalChats with explicit "gemini" includes source field in FormData
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, source: "gemini", imported: 5, updated: 1, skipped: 0, messages: 40 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const geminiRes = await authApi.importExternalChats(file, "gemini");
      expect(geminiRes.source).toBe("gemini");
      const [, geminiInit] = fetchMock.mock.calls[2] as [string, RequestInit];
      const geminiForm = geminiInit.body as FormData;
      expect(geminiForm.get("source")).toBe("gemini");
    } finally {
      localStorage.removeItem("dr_token");
      globalThis.fetch = origFetch;
    }
  });
});
