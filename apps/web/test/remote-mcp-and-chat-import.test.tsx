// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createMcpTokenMock,
  getMcpStatusMock,
  revokeMcpTokensMock,
  previewExternalChatsMock,
  importExternalChatsMock,
  getGeminiCliKeyMock,
  saveGeminiCliKeyMock,
  deleteGeminiCliKeyMock,
  getToolsMock,
  getApiBaseMock,
} = vi.hoisted(() => ({
  createMcpTokenMock: vi.fn(),
  getMcpStatusMock: vi.fn(),
  revokeMcpTokensMock: vi.fn(),
  previewExternalChatsMock: vi.fn(),
  importExternalChatsMock: vi.fn(),
  getGeminiCliKeyMock: vi.fn(),
  saveGeminiCliKeyMock: vi.fn(),
  deleteGeminiCliKeyMock: vi.fn(),
  getToolsMock: vi.fn(),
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
      getMcpStatus: getMcpStatusMock,
      revokeMcpTokens: revokeMcpTokensMock,
      previewExternalChats: previewExternalChatsMock,
      importExternalChats: importExternalChatsMock,
      getGeminiCliKey: getGeminiCliKeyMock,
      saveGeminiCliKey: saveGeminiCliKeyMock,
      deleteGeminiCliKey: deleteGeminiCliKeyMock,
      getTools: getToolsMock,
    },
  };
});

import "../src/lib/i18n/zh-CN";
import { I18nContext } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import { BRAND_COLORS, BrandMark } from "../src/components/aurora/BrandMark";
import { RemoteMcpCard, computeRemoteMcpUrl } from "../src/components/collector/RemoteMcpCard";
import { ChatExportImportCard } from "../src/components/profile/ChatExportImportCard";
import { GeminiCliKeyCard } from "../src/components/profile/GeminiCliKeyCard";
import ToolsPage from "../src/app/tools/page";
import { authApi } from "../src/lib/api/auth";
import { memoryApi } from "../src/lib/api/memory";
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
  getMcpStatusMock.mockReset().mockResolvedValue({
    mcp_url: "https://mem.ihasy.com/mcp",
    mcp_token_version: 1,
    revoked_at: null,
    recent_activity: [],
  });
  revokeMcpTokensMock.mockReset();
  previewExternalChatsMock.mockReset();
  importExternalChatsMock.mockReset();
  getGeminiCliKeyMock.mockReset().mockResolvedValue({
    configured: false,
    masked_key: "",
    updated_at: null,
  });
  saveGeminiCliKeyMock.mockReset();
  deleteGeminiCliKeyMock.mockReset();
  getToolsMock.mockReset().mockResolvedValue([]);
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

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("RemoteMcpCard", () => {
  it("computes clean Remote MCP URL, copies it, and switches across Claude / ChatGPT / Gemini / Token tabs", async () => {
    expect(computeRemoteMcpUrl("https://mem.ihasy.com///")).toBe("https://mem.ihasy.com/mcp");

    await renderCard(<RemoteMcpCard />);

    const urlNode = host.querySelector('[data-testid="remote-mcp-url"]');
    expect(urlNode?.textContent).toBe("https://mem.ihasy.com/mcp");

    // Empty activity hint shown cleanly
    expect(host.querySelector('[data-testid="remote-mcp-activity-empty"]')?.textContent).toContain(
      "暂无外部客户端接入记录",
    );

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

  it("displays recent remote MCP activity and executes independent revocation with inline 2-click confirm", async () => {
    const fiveMinsAgo = new Date(Date.now() - 5 * 60_000).toISOString();
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const revokedNow = new Date().toISOString();

    getMcpStatusMock
      .mockResolvedValueOnce({
        mcp_url: "https://mem.ihasy.com/mcp",
        mcp_token_version: 2,
        revoked_at: twoHoursAgo,
        recent_activity: [
          {
            client_name: "Claude Desktop (macOS)",
            scope: "mcp:full",
            auth_method: "oauth",
            last_used_at: fiveMinsAgo,
            ip_hint: "10.0.0.*",
          },
          {
            client_name: "ChatGPT Web Connector",
            scope: "mcp:memory",
            auth_method: "personal_token",
            last_used_at: twoHoursAgo,
          },
        ],
      })
      .mockResolvedValueOnce({
        mcp_url: "https://mem.ihasy.com/mcp",
        mcp_token_version: 3,
        revoked_at: revokedNow,
        recent_activity: [],
      });

    createMcpTokenMock.mockResolvedValueOnce({
      access_token: "mcp_tok_to_be_cleared",
      token_type: "bearer",
      scope: "mcp:full",
      expires_in: 86400 * 30,
    });

    revokeMcpTokensMock.mockResolvedValueOnce({
      ok: true,
      mcp_token_version: 3,
      revoked_at: revokedNow,
    });

    await renderCard(<RemoteMcpCard />);

    expect(getMcpStatusMock).toHaveBeenCalledTimes(1);
    const items = host.querySelectorAll('[data-testid="remote-mcp-activity-item"]');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Claude Desktop (macOS)");
    expect(items[0]?.textContent).toContain("完整权限");
    expect(items[0]?.textContent).toContain("OAuth 授权");
    expect(items[1]?.textContent).toContain("ChatGPT Web Connector");
    expect(items[1]?.textContent).toContain("仅记忆");
    expect(host.querySelector('[data-testid="remote-mcp-revoked-at"]')?.textContent).toContain(
      "上次撤销",
    );

    // Generate a one-time token first to verify revocation clears it
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-tab-token"]')?.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-generate-token"]')?.click();
    });
    expect(host.querySelector('[data-testid="remote-mcp-token-box"]')).not.toBeNull();

    // First click opens inline confirmation, cancel closes without revoking
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-revoke-btn"]')?.click();
    });
    expect(host.querySelector('[data-testid="remote-mcp-revoke-confirm-box"]')).not.toBeNull();
    expect(revokeMcpTokensMock).not.toHaveBeenCalled();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-revoke-cancel"]')?.click();
    });
    expect(host.querySelector('[data-testid="remote-mcp-revoke-confirm-box"]')).toBeNull();
    expect(revokeMcpTokensMock).not.toHaveBeenCalled();

    // Second click confirms revocation
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-revoke-btn"]')?.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-revoke-confirm"]')?.click();
    });

    expect(revokeMcpTokensMock).toHaveBeenCalledTimes(1);
    expect(getMcpStatusMock).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="remote-mcp-token-box"]')).toBeNull();
    expect(host.querySelector('[data-testid="remote-mcp-revoke-success"]')?.textContent).toContain(
      "不受影响",
    );
    expect(host.querySelector('[data-testid="remote-mcp-activity-empty"]')).not.toBeNull();
  });
});

describe("ChatExportImportCard", () => {
  it("runs 2-step preview-before-import flow with skipped attachments, sample titles, and final result card", async () => {
    previewExternalChatsMock.mockResolvedValueOnce({
      ok: true,
      detected_source: "claude",
      tool_id: "claude_web",
      total_conversations: 17,
      total_messages: 248,
      skipped_attachments: 7,
      sample_titles: [
        "Suzuki 偶联反应催化剂筛选",
        "HPLC 梯度洗脱方法优化",
        "核磁氢谱裂分峰归属分析",
        "重结晶溶剂体系对比",
        "第五条标题不应超出四条上限",
      ],
      warnings: ["1 archive entry had empty turns"],
    });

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

    // Step 1 -> Step 2 preview card rendered, import NOT called yet
    expect(previewExternalChatsMock).toHaveBeenCalledWith(exportFile, "claude");
    expect(importExternalChatsMock).not.toHaveBeenCalled();

    const previewCard = host.querySelector('[data-testid="chat-import-preview"]');
    expect(previewCard).not.toBeNull();
    expect(host.querySelector('[data-testid="chat-import-preview-source"]')?.textContent).toContain(
      "Claude",
    );
    expect(host.querySelector('[data-testid="chat-import-preview-conversations"]')?.textContent).toContain("17");
    expect(host.querySelector('[data-testid="chat-import-preview-messages"]')?.textContent).toContain("248");
    expect(
      host.querySelector('[data-testid="chat-import-preview-skipped-attachments"]')?.textContent,
    ).toContain("已自动跳过 7 个图片/音视频附件");

    const samplesNode = host.querySelector('[data-testid="chat-import-preview-samples"]');
    expect(samplesNode?.querySelectorAll("li")).toHaveLength(4);
    expect(samplesNode?.textContent).toContain("Suzuki 偶联反应催化剂筛选");
    expect(samplesNode?.textContent).not.toContain("第五条标题不应超出四条上限");

    // Step 2 -> Confirm import
    const confirmBtn = host.querySelector<HTMLButtonElement>('[data-testid="chat-import-confirm"]');
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.click();
    });

    expect(importExternalChatsMock).toHaveBeenCalledWith(exportFile, "claude");
    expect(host.querySelector('[data-testid="chat-import-preview"]')).toBeNull();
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
    expect(host.querySelector('a[href="/tools"]')).not.toBeNull();
    expect(host.querySelector('a[href="/daily"]')).not.toBeNull();
    expect(host.querySelector('a[href="/search"]')).not.toBeNull();
  });

  it("supports cancelling a preview and displays clean error alerts on preview or import failure", async () => {
    previewExternalChatsMock
      .mockResolvedValueOnce({
        ok: true,
        detected_source: "chatgpt",
        tool_id: "chatgpt",
        total_conversations: 3,
        total_messages: 18,
        skipped_attachments: 0,
        sample_titles: ["Reaction notes"],
        warnings: [],
      })
      .mockRejectedValueOnce(new Error("Unsupported archive format"));

    await renderCard(<ChatExportImportCard />, "en-US");

    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-import-file-input"]')!;
    const goodFile = new File(["[]"], "export.zip", { type: "application/zip" });
    Object.defineProperty(input, "files", { value: [goodFile], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="chat-import-preview"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="chat-import-preview-skipped-attachments"]')).toBeNull();

    // Cancel & reselect clears preview
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="chat-import-cancel"]')?.click();
    });
    expect(host.querySelector('[data-testid="chat-import-preview"]')).toBeNull();
    expect(host.querySelector('[data-testid="chat-import-selected-file"]')).toBeNull();

    // Preview error alert
    const badFile = new File(["oops"], "broken.zip", { type: "application/zip" });
    Object.defineProperty(input, "files", { value: [badFile], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(previewExternalChatsMock).toHaveBeenLastCalledWith(badFile, "auto");
    expect(host.querySelector('[data-testid="chat-import-error"]')?.textContent).toContain(
      "Unsupported archive format",
    );
  });
});

describe("GeminiCliKeyCard", () => {
  it("loads status on mount, saves a new API key, and clears it cleanly", async () => {
    getGeminiCliKeyMock.mockResolvedValueOnce({
      configured: false,
      masked_key: "",
      updated_at: null,
    });
    saveGeminiCliKeyMock.mockResolvedValueOnce({
      configured: true,
      masked_key: "AIz••••789",
      updated_at: "2026-12-28T09:00:00Z",
    });
    deleteGeminiCliKeyMock.mockResolvedValueOnce({
      configured: false,
      masked_key: "",
      updated_at: null,
    });

    await renderCard(<GeminiCliKeyCard />);

    expect(getGeminiCliKeyMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="gemini-cli-status"]')?.textContent).toContain("未配置");
    expect(host.querySelector('[data-testid="gemini-cli-delete-btn"]')).toBeNull();

    const input = host.querySelector<HTMLInputElement>('[data-testid="gemini-cli-key-input"]');
    expect(input).not.toBeNull();
    expect(input?.type).toBe("password");
    expect(input?.autocomplete).toBe("off");

    // Fill key and save
    await act(async () => {
      setNativeInputValue(input!, "  AIzaSyRealKey123456789  ");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gemini-cli-save-btn"]')?.click();
    });

    expect(saveGeminiCliKeyMock).toHaveBeenCalledWith("AIzaSyRealKey123456789");
    expect(input!.value).toBe("");
    expect(host.querySelector('[data-testid="gemini-cli-status"]')?.textContent).toContain("已配置");
    expect(host.querySelector('[data-testid="gemini-cli-masked-key"]')?.textContent).toBe("AIz••••789");
    expect(host.querySelector('[data-testid="gemini-cli-success"]')?.textContent).toContain("加密保存");
    expect(host.querySelector('[data-testid="gemini-cli-delete-btn"]')).not.toBeNull();

    // Clear key
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gemini-cli-delete-btn"]')?.click();
    });

    expect(deleteGeminiCliKeyMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="gemini-cli-status"]')?.textContent).toContain("未配置");
    expect(host.querySelector('[data-testid="gemini-cli-masked-key"]')).toBeNull();
    expect(host.querySelector('[data-testid="gemini-cli-delete-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="gemini-cli-success"]')?.textContent).toContain("已清除");
  });

  it("displays an error alert when saving Gemini CLI key fails", async () => {
    saveGeminiCliKeyMock.mockRejectedValueOnce(new Error("Invalid key format"));

    await renderCard(<GeminiCliKeyCard />, "en-US");

    const input = host.querySelector<HTMLInputElement>('[data-testid="gemini-cli-key-input"]')!;
    await act(async () => {
      setNativeInputValue(input, "bad-key");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gemini-cli-save-btn"]')?.click();
    });

    expect(host.querySelector('[data-testid="gemini-cli-error"]')?.textContent).toContain(
      "Invalid key format",
    );
  });
});

describe("ToolsPage source filter", () => {
  const sampleTools = [
    { id: "claude_desktop", display_name: "Claude Desktop", icon: null, total_files: 12, total_size_bytes: 1024, last_sync_at: "2026-12-28T08:00:00Z" },
    { id: "chatgpt", display_name: "ChatGPT", icon: null, total_files: 35, total_size_bytes: 2048, last_sync_at: "2026-12-28T08:00:00Z" },
    { id: "gemini_app", display_name: "Gemini App", icon: null, total_files: 8, total_size_bytes: 512, last_sync_at: "2026-12-28T08:00:00Z" },
    { id: "external_chat", display_name: "External Chat", icon: null, total_files: 4, total_size_bytes: 256, last_sync_at: "2026-12-28T08:00:00Z" },
    { id: "claude_code", display_name: "Claude Code", icon: null, total_files: 90, total_size_bytes: 9000, last_sync_at: "2026-12-28T08:00:00Z" },
    { id: "codex", display_name: "Codex", icon: null, total_files: 40, total_size_bytes: 4000, last_sync_at: "2026-12-28T08:00:00Z" },
    { id: "cursor", display_name: "Cursor", icon: null, total_files: 20, total_size_bytes: 2000, last_sync_at: "2026-12-28T08:00:00Z" },
  ];

  it("filters cleanly across all, external, and dev source tabs with live counts", async () => {
    getToolsMock.mockResolvedValueOnce(sampleTools);

    await renderCard(<ToolsPage />);

    expect(host.querySelector('[data-testid="tools-filter-count-all"]')?.textContent).toBe("7");
    expect(host.querySelector('[data-testid="tools-filter-count-external"]')?.textContent).toBe("4");
    expect(host.querySelector('[data-testid="tools-filter-count-dev"]')?.textContent).toBe("3");
    expect(host.querySelectorAll('[data-testid="tools-grid"] a')).toHaveLength(7);

    // Switch to external (Desktop & Cloud Chats)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="tools-filter-external"]')?.click();
    });
    const externalLinks = Array.from(host.querySelectorAll<HTMLAnchorElement>('[data-testid="tools-grid"] a')).map(
      (a) => a.getAttribute("href"),
    );
    expect(externalLinks).toEqual([
      "/tools/claude_desktop",
      "/tools/chatgpt",
      "/tools/gemini_app",
      "/tools/external_chat",
    ]);

    // Switch to dev (CLI & Editors)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="tools-filter-dev"]')?.click();
    });
    const devLinks = Array.from(host.querySelectorAll<HTMLAnchorElement>('[data-testid="tools-grid"] a')).map(
      (a) => a.getAttribute("href"),
    );
    expect(devLinks).toEqual(["/tools/claude_code", "/tools/codex", "/tools/cursor"]);

    // Switch back to all
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="tools-filter-all"]')?.click();
    });
    expect(host.querySelectorAll('[data-testid="tools-grid"] a')).toHaveLength(7);
  });

  it("renders a clean empty state with profile import link when a category has no items", async () => {
    getToolsMock.mockResolvedValueOnce([sampleTools[4]!]); // Only claude_code

    await renderCard(<ToolsPage />);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="tools-filter-external"]')?.click();
    });

    const empty = host.querySelector('[data-testid="tools-empty-state"]');
    expect(empty).not.toBeNull();
    expect(empty?.textContent).toContain("暂无桌面与云端对话来源");
    expect(empty?.querySelector('a[href="/profile"]')).not.toBeNull();
  });
});

describe("BrandMark, desktop mcpSnippets & API contracts", () => {
  it("renders claude_desktop, claude_web, gemini_app, gemini_cli, chatgpt, external_chat, and alma without throwing", () => {
    const ids = [
      "claude_desktop",
      "claude_web",
      "gemini_app",
      "gemini_cli",
      "chatgpt",
      "external_chat",
      "alma",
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

  it("authApi and memoryApi send expected HTTP requests and FormData for MCP status/revoke, chat preview/import, and Gemini CLI key", async () => {
    const origFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    localStorage.setItem("dr_token", "jwt_test_token");
    try {
      // createMcpToken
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

      // getMcpStatus
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ mcp_url: "https://mem.ihasy.com/mcp", mcp_token_version: 2, revoked_at: null, recent_activity: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const statusRes = await authApi.getMcpStatus();
      expect(statusRes.mcp_token_version).toBe(2);
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringMatching(/\/api\/auth\/mcp-status$/),
        expect.any(Object),
      );

      // revokeMcpTokens
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, mcp_token_version: 3, revoked_at: "2026-12-28T09:00:00Z" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const revokeRes = await authApi.revokeMcpTokens();
      expect(revokeRes.ok).toBe(true);
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringMatching(/\/api\/auth\/mcp-revoke$/),
        expect.objectContaining({ method: "POST" }),
      );

      // previewExternalChats
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            detected_source: "chatgpt",
            tool_id: "chatgpt",
            total_conversations: 4,
            total_messages: 32,
            skipped_attachments: 2,
            sample_titles: ["Title A"],
            warnings: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const file = new File(["[]"], "conversations.json", { type: "application/json" });
      const previewRes = await authApi.previewExternalChats(file, "auto");
      expect(previewRes.total_conversations).toBe(4);
      const [previewUrl, previewInit] = fetchMock.mock.calls[3] as [string, RequestInit];
      expect(previewUrl).toMatch(/\/api\/data\/import-chats\/preview$/);
      const previewForm = previewInit.body as FormData;
      expect(previewForm.get("file")).toBe(file);
      expect(previewForm.get("source")).toBeNull();

      // importExternalChats with explicit "gemini"
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, source: "gemini", imported: 5, updated: 1, skipped: 0, messages: 40 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const geminiRes = await authApi.importExternalChats(file, "gemini");
      expect(geminiRes.source).toBe("gemini");
      const [importUrl, geminiInit] = fetchMock.mock.calls[4] as [string, RequestInit];
      expect(importUrl).toMatch(/\/api\/data\/import-chats$/);
      const geminiForm = geminiInit.body as FormData;
      expect(geminiForm.get("source")).toBe("gemini");

      // Gemini CLI key GET / PUT / DELETE
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ configured: false, masked_key: "", updated_at: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const getKeyRes = await memoryApi.getGeminiCliKey();
      expect(getKeyRes.configured).toBe(false);
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringMatching(/\/api\/profile\/llm\/gemini-cli$/),
        expect.any(Object),
      );

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ configured: true, masked_key: "AIz••••xyz", updated_at: "2026-12-28T09:05:00Z" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const saveKeyRes = await memoryApi.saveGeminiCliKey("AIzaTest123xyz");
      expect(saveKeyRes.masked_key).toBe("AIz••••xyz");
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringMatching(/\/api\/profile\/llm\/gemini-cli$/),
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ api_key: "AIzaTest123xyz" }),
        }),
      );

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ configured: false, masked_key: "", updated_at: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const deleteKeyRes = await memoryApi.deleteGeminiCliKey();
      expect(deleteKeyRes.configured).toBe(false);
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringMatching(/\/api\/profile\/llm\/gemini-cli$/),
        expect.objectContaining({ method: "DELETE" }),
      );
    } finally {
      localStorage.removeItem("dr_token");
      globalThis.fetch = origFetch;
    }
  });
});
