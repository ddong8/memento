import { describe, expect, it } from "vitest";

import {
  AGENT_TOOL_IDS,
  ASK_STREAM_EVENT_TYPES,
  DEFAULT_PAGINATION_LIMIT,
  DEFAULT_PAGINATION_MAX_LIMIT,
  DEFAULT_PAGINATION_MAX_OFFSET,
  DEFAULT_QUOTA_STALE_MS,
  MANAGED_REMOTE_TASK_MODES,
  QUOTA_AGENT_TOOL_IDS,
  SCOPED_MEDIA_TOKEN_SCOPES,
  TERMINAL_ASK_STREAM_EVENT_TYPES,
  TOKEN_SCOPES,
  USER_ROLE_RANK,
  USER_ROLES,
  canAccessAdminScope,
  clampPagination,
  extractApiErrorMessage,
  hasRoleAtLeast,
  isAdminRole,
  isAgentToolId,
  isApiErrorEnvelope,
  isApiValidationErrorItem,
  isAskStreamEvent,
  isAskStreamEventType,
  isAuthSessionSummary,
  isManagedPolicySchema,
  isManagedRemoteTaskMode,
  isMediaTicketPayload,
  isQuotaSnapshotStale,
  isScopedMediaTokenScope,
  isTerminalAskStreamEvent,
  isTokenScope,
  isUserRole,
  isWechatTicketPayload,
  normalizeAgentToolId,
  parseManagedPolicySchema,
  type AgentToolId,
  type ApiErrorEnvelope,
  type AskStreamEvent,
  type AskStreamEventType,
  type AuthSessionSummary,
  type DeviceQuotaSnapshot,
  type DeviceSummaryDto,
  type ManagedPolicySchema,
  type PaginationParams,
  type TokenScope,
  type UserRole,
  type WechatTicketPayload,
} from "../src/index.js";

describe("auth & role contracts", () => {
  it("recognizes canonical UserRole and TokenScope values and rejects unknown inputs", () => {
    expect(USER_ROLES).toEqual(["owner", "admin", "member", "viewer"]);
    expect(TOKEN_SCOPES).toEqual(["full", "collector_exchange", "media_ticket", "stream_ticket", "refresh"]);
    expect(SCOPED_MEDIA_TOKEN_SCOPES).toEqual(["media_ticket", "stream_ticket"]);
    expect(isScopedMediaTokenScope("media_ticket")).toBe(true);
    expect(isScopedMediaTokenScope("stream_ticket")).toBe(true);
    expect(isScopedMediaTokenScope("full")).toBe(false);
    expect(isMediaTicketPayload({ ticket: "jwt.a.b", scope: "media_ticket", expires_in: 900, expires_at: 1800000000 })).toBe(true);
    expect(isMediaTicketPayload({ ticket: "jwt.a.b", scope: "full", expires_in: 900, expires_at: 1800000000 })).toBe(false);

    for (const role of USER_ROLES) {
      expect(isUserRole(role)).toBe(true);
    }
    expect(isUserRole("pending")).toBe(false);
    expect(isUserRole("superadmin")).toBe(false);
    expect(isUserRole(null)).toBe(false);
    expect(isUserRole(123)).toBe(false);

    for (const scope of TOKEN_SCOPES) {
      expect(isTokenScope(scope)).toBe(true);
    }
    expect(isTokenScope("admin")).toBe(false);
    expect(isTokenScope("")).toBe(false);
    expect(isTokenScope(undefined)).toBe(false);
  });

  it("enforces role hierarchy and blocks collector_exchange tokens from admin scope", () => {
    expect(USER_ROLE_RANK.owner).toBeGreaterThan(USER_ROLE_RANK.admin);
    expect(USER_ROLE_RANK.admin).toBeGreaterThan(USER_ROLE_RANK.member);
    expect(USER_ROLE_RANK.member).toBeGreaterThan(USER_ROLE_RANK.viewer);

    expect(hasRoleAtLeast("owner", "owner")).toBe(true);
    expect(hasRoleAtLeast("owner", "viewer")).toBe(true);
    expect(hasRoleAtLeast("admin", "member")).toBe(true);
    expect(hasRoleAtLeast("admin", "owner")).toBe(false);
    expect(hasRoleAtLeast("viewer", "member")).toBe(false);

    expect(isAdminRole("owner")).toBe(true);
    expect(isAdminRole("admin")).toBe(true);
    expect(isAdminRole("member")).toBe(false);
    expect(isAdminRole("viewer")).toBe(false);

    expect(canAccessAdminScope("owner", "full")).toBe(true);
    expect(canAccessAdminScope("admin", "full")).toBe(true);
    expect(canAccessAdminScope("owner", "collector_exchange")).toBe(false);
    expect(canAccessAdminScope("admin", "collector_exchange")).toBe(false);
    expect(canAccessAdminScope("member", "full")).toBe(false);
    expect(canAccessAdminScope("viewer", "full")).toBe(false);
  });

  it("validates AuthSessionSummary shapes accurately", () => {
    const valid: AuthSessionSummary = {
      user_id: "u-123",
      email: "owner@example.com",
      name: "Owner",
      role: "owner" satisfies UserRole,
      status: "active",
      scope: "full" satisfies TokenScope,
      token_version: 2,
      avatar_url: null,
      collector_token: "abc123",
      expires_at: 1893456000,
    };
    expect(isAuthSessionSummary(valid)).toBe(true);
    expect(isAuthSessionSummary({ user_id: "u-2", role: "member", scope: "collector_exchange" })).toBe(true);

    expect(isAuthSessionSummary(null)).toBe(false);
    expect(isAuthSessionSummary({ user_id: "", role: "viewer", scope: "full" })).toBe(false);
    expect(isAuthSessionSummary({ user_id: "u-1", role: "root", scope: "full" })).toBe(false);
    expect(isAuthSessionSummary({ user_id: "u-1", role: "admin", scope: "limited" })).toBe(false);
    expect(isAuthSessionSummary({ user_id: "u-1", role: "admin", scope: "full", token_version: 0 })).toBe(false);
    expect(isAuthSessionSummary({ user_id: "u-1", role: "admin", scope: "full", token_version: 1.5 })).toBe(false);
    expect(isAuthSessionSummary({ user_id: "u-1", role: "admin", scope: "full", expires_at: Number.NaN })).toBe(false);
  });

  it("validates WechatTicketPayload requiring ticket, challenge, nonce, and positive expires_in", () => {
    const payload: WechatTicketPayload = {
      ticket: "482910",
      challenge: "c2VjdXJlLWNoYWxsZW5nZQ",
      nonce: "c2VjdXJlLWNoYWxsZW5nZQ",
      expires_in: 300,
    };
    expect(isWechatTicketPayload(payload)).toBe(true);

    expect(isWechatTicketPayload({ ticket: "482910", expires_in: 300 })).toBe(false);
    expect(isWechatTicketPayload({ ...payload, challenge: "   " })).toBe(false);
    expect(isWechatTicketPayload({ ...payload, nonce: "" })).toBe(false);
    expect(isWechatTicketPayload({ ...payload, expires_in: 0 })).toBe(false);
    expect(isWechatTicketPayload({ ...payload, expires_in: -10 })).toBe(false);
    expect(isWechatTicketPayload({ ...payload, expires_in: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isWechatTicketPayload([])).toBe(false);
  });
});

describe("ask stream SSE event contracts", () => {
  it("keeps ASK_STREAM_EVENT_TYPES aligned with AskStreamEvent discriminants", () => {
    expect(ASK_STREAM_EVENT_TYPES).toContain("run_started");
    expect(ASK_STREAM_EVENT_TYPES).toContain("conversation_id");
    expect(ASK_STREAM_EVENT_TYPES).toContain("alert");
    expect(ASK_STREAM_EVENT_TYPES).toContain("task_event");
    expect(ASK_STREAM_EVENT_TYPES).toContain("done");
    expect(TERMINAL_ASK_STREAM_EVENT_TYPES).toEqual(["done", "cancelled", "error"]);

    for (const type of ASK_STREAM_EVENT_TYPES) {
      expect(isAskStreamEventType(type)).toBe(true);
    }
    expect(isAskStreamEventType("unknown_event")).toBe(false);
    expect(isAskStreamEventType(42)).toBe(false);
  });

  it("validates discriminated AskStreamEvent payloads and terminal states", () => {
    const samples: AskStreamEvent[] = [
      { type: "run_started", conversation_id: "c1", run_id: "r1", execution_mode: "claude" },
      { type: "conversation_id", id: "c1", title: "Test" },
      { type: "sources", sources: [{ document_id: "d1", title: "Doc" }] },
      { type: "context_stats", estimated_tokens: 1200, budget_tokens: 64_000 },
      { type: "context_compacted", scope: "history", before_tokens: 50_000, after_tokens: 10_000 },
      { type: "tool_call", id: "tc1", name: "run_on_device", binary: "claude", args: { action: "agent" } },
      { type: "task_progress", task_id: "t1", status: "running" },
      { type: "task_chunk", task_id: "t1", stream: "stdout", text: "ok\n" },
      { type: "tool_stream", task_id: "t1", text: "streaming..." },
      { type: "task_alert", task_id: "t1", alert: { label: "rm -rf", tool: "Bash" } },
      { type: "alert", level: "warn", code: "completion_guard", message: "未检测到验证" },
      { type: "task_event", task_id: "t1", event: { kind: "tool", id: "step1", name: "Bash", status: "done" } },
      { type: "checkpoint", data: { task_id: "t1", session_id: "s1" } },
      { type: "tool_result", task_id: "t1", result: { status: "succeeded", session_reset: false } },
      { type: "thinking", text: "step by step" },
      { type: "delta", text: "hello" },
      { type: "done", duration_ms: 420 },
      { type: "cancelled", message: "user cancelled" },
      { type: "error", message: "boom" },
      { type: "ping" },
    ];

    const seenTypes = new Set<AskStreamEventType>();
    for (const evt of samples) {
      seenTypes.add(evt.type);
      expect(isAskStreamEvent(evt)).toBe(true);
    }
    expect(seenTypes.size).toBe(ASK_STREAM_EVENT_TYPES.length);

    expect(isTerminalAskStreamEvent({ type: "done" })).toBe(true);
    expect(isTerminalAskStreamEvent({ type: "cancelled" })).toBe(true);
    expect(isTerminalAskStreamEvent({ type: "error" })).toBe(true);
    expect(isTerminalAskStreamEvent({ type: "delta" })).toBe(false);
    expect(isTerminalAskStreamEvent({ type: "ping" })).toBe(false);

    // Malformed payloads rejected
    expect(isAskStreamEvent(null)).toBe(false);
    expect(isAskStreamEvent({ type: "conversation_id" })).toBe(false);
    expect(isAskStreamEvent({ type: "conversation_id", id: "" })).toBe(false);
    expect(isAskStreamEvent({ type: "sources", sources: "not-array" })).toBe(false);
    expect(isAskStreamEvent({ type: "delta", text: 123 })).toBe(false);
    expect(isAskStreamEvent({ type: "task_chunk", stream: "stdin", text: "x" })).toBe(false);
    expect(isAskStreamEvent({ type: "tool_stream", stream: "stdin", text: "x" })).toBe(false);
    expect(isAskStreamEvent({ type: "task_event", event: {} })).toBe(false);
    expect(isAskStreamEvent({ type: "alert" })).toBe(false);
    expect(isAskStreamEvent({ type: "error" })).toBe(false);
    expect(isAskStreamEvent({ type: "tool_result", result: null })).toBe(false);
  });
});

describe("device, agent tool & managed policy contracts", () => {
  it("normalizes canonical AgentToolId and CLI aliases safely", () => {
    expect(QUOTA_AGENT_TOOL_IDS).toEqual(["antigravity", "claude_code", "codex", "workbuddy"]);
    for (const id of AGENT_TOOL_IDS) {
      expect(isAgentToolId(id)).toBe(true);
      expect(normalizeAgentToolId(id)).toBe(id);
    }

    expect(normalizeAgentToolId("claude")).toBe("claude_code");
    expect(normalizeAgentToolId("Claude-Code")).toBe("claude_code");
    expect(normalizeAgentToolId("  AGY ")).toBe("antigravity");
    expect(normalizeAgentToolId("codebuddy")).toBe("workbuddy");
    expect(normalizeAgentToolId("gemini-cli")).toBe("gemini");
    expect(normalizeAgentToolId("copilot_cli")).toBe("copilot");
    expect(normalizeAgentToolId("Alma")).toBe("alma");

    // Prototype keys and invalid inputs must return null
    expect(normalizeAgentToolId("constructor")).toBeNull();
    expect(normalizeAgentToolId("__proto__")).toBeNull();
    expect(normalizeAgentToolId("unknown_tool")).toBeNull();
    expect(normalizeAgentToolId("")).toBeNull();
    expect(normalizeAgentToolId(null)).toBeNull();
    expect(isAgentToolId("claude")).toBe(false);
  });

  it("models DeviceQuotaSnapshot and computes staleness accurately", () => {
    const now = Date.parse("2026-12-19T12:00:00Z");
    const freshSnapshot: DeviceQuotaSnapshot = {
      device_id: "dev-hash-1",
      device_name: "MacBook Pro",
      timestamp: "2026-12-19T11:55:00Z",
      device_online: true,
      tools: {
        claude_code: {
          tool: "claude_code",
          name: "Claude Code",
          available: true,
          remaining_percent: 82,
          quota_type: "dynamic_rate_limit",
        },
      },
    };
    expect(isQuotaSnapshotStale(freshSnapshot, now)).toBe(false);
    expect(isQuotaSnapshotStale({ ...freshSnapshot, device_online: false }, now)).toBe(true);
    expect(isQuotaSnapshotStale({ ...freshSnapshot, stale: true }, now)).toBe(true);
    expect(
      isQuotaSnapshotStale(
        { ...freshSnapshot, timestamp: new Date(now - DEFAULT_QUOTA_STALE_MS - 1000).toISOString() },
        now,
      ),
    ).toBe(true);
    expect(isQuotaSnapshotStale({ ...freshSnapshot, timestamp: "invalid-date" }, now)).toBe(true);

    const device: DeviceSummaryDto = {
      id: "00000000-0000-0000-0000-000000000001",
      name: "Mac mini",
      device_id: "dev-hash-1",
      collector_version: "1.0.218",
      last_heartbeat: "2026-12-19T11:59:50Z",
      online: true,
      document_count: 1024,
      tools: ["claude_code" satisfies AgentToolId, "codex" satisfies AgentToolId, "obsidian"],
      acp_agents: ["opencode", "cursor"],
    };
    expect(device.online).toBe(true);
    expect(device.tools).toContain("claude_code");
  });

  it("validates and fault-tolerantly parses ManagedPolicySchema", () => {
    expect(MANAGED_REMOTE_TASK_MODES).toEqual(["all", "agent", "none"]);
    expect(isManagedRemoteTaskMode("agent")).toBe(true);
    expect(isManagedRemoteTaskMode("shell")).toBe(false);

    const validSchema: ManagedPolicySchema = {
      server_url: "https://memento.corp.example.com",
      remote_tasks: "agent",
      allowed_roots: ["~/work", "/srv/repos"],
    };
    expect(isManagedPolicySchema(validSchema)).toBe(true);
    expect(isManagedPolicySchema({})).toBe(true);

    // Rejects invalid schemes, modes, non-arrays, NUL bytes
    expect(isManagedPolicySchema({ server_url: "ftp://evil.example.com" })).toBe(false);
    expect(isManagedPolicySchema({ server_url: "javascript:alert(1)" })).toBe(false);
    expect(isManagedPolicySchema({ remote_tasks: "shell" })).toBe(false);
    expect(isManagedPolicySchema({ allowed_roots: "/srv/repos" })).toBe(false);
    expect(isManagedPolicySchema({ allowed_roots: ["/srv/repos\0/etc"] })).toBe(false);
    expect(isManagedPolicySchema({ allowed_roots: ["   "] })).toBe(false);
    expect(isManagedPolicySchema(null)).toBe(false);

    // Fault-tolerant parser ignores broken fields individually without locking out valid fields
    expect(
      parseManagedPolicySchema(
        JSON.stringify({
          server_url: "https://corp.example.com///",
          remote_tasks: "none",
          allowed_roots: [" ~/work ", "/srv/repos", "~/work", "", "/bad\0path", 42],
        }),
      ),
    ).toEqual({
      serverUrl: "https://corp.example.com",
      remoteTasks: "none",
      allowedRoots: ["~/work", "/srv/repos"],
    });

    expect(parseManagedPolicySchema("{malformed json")).toEqual({
      remoteTasks: "all",
      allowedRoots: [],
    });

    expect(
      parseManagedPolicySchema({
        server_url: "file:///etc/passwd",
        remote_tasks: "invalid_mode",
        allowed_roots: "not-an-array",
      }),
    ).toEqual({
      remoteTasks: "all",
      allowedRoots: [],
    });
  });
});

describe("pagination & API error contracts", () => {
  it("clamps PaginationParams with defaults, bounds, string parsing, and non-finite guards", () => {
    expect(clampPagination()).toEqual({ limit: DEFAULT_PAGINATION_LIMIT, offset: 0 });
    expect(clampPagination(null)).toEqual({ limit: DEFAULT_PAGINATION_LIMIT, offset: 0 });
    expect(clampPagination({ limit: "25", offset: "10" })).toEqual({ limit: 25, offset: 10 });

    // Clamps out-of-range values
    expect(clampPagination({ limit: -5, offset: -100 })).toEqual({ limit: 1, offset: 0 });
    expect(clampPagination({ limit: 0, offset: -0 })).toEqual({ limit: 1, offset: 0 });
    expect(Object.is(clampPagination({ offset: -0 }).offset, 0)).toBe(true);
    expect(clampPagination({ limit: 999_999, offset: 9_999_999 })).toEqual({
      limit: DEFAULT_PAGINATION_MAX_LIMIT,
      offset: DEFAULT_PAGINATION_MAX_OFFSET,
    });

    // Rejects NaN, Infinity, malformed strings and falls back safely to defaults
    const badInputs: PaginationParams[] = [
      { limit: Number.NaN, offset: Number.NaN },
      { limit: Number.POSITIVE_INFINITY, offset: Number.NEGATIVE_INFINITY },
      { limit: "12abc", offset: "   " },
      { limit: "", offset: "Infinity" },
    ];
    for (const input of badInputs) {
      expect(clampPagination(input, { defaultLimit: 20, defaultOffset: 5 })).toEqual({ limit: 20, offset: 5 });
    }

    // Supports custom bounds including minLimit = 0 (used by full-turn history fetches)
    expect(
      clampPagination(
        { limit: "0", offset: "15.9" },
        { defaultLimit: 100, minLimit: 0, maxLimit: 200, maxOffset: 50 },
      ),
    ).toEqual({ limit: 0, offset: 15 });

    // Handles inverted options safely (maxLimit < minLimit -> raised to minLimit)
    expect(clampPagination({ limit: 10 }, { minLimit: 20, maxLimit: 5, defaultLimit: 10 })).toEqual({
      limit: 20,
      offset: 0,
    });
  });

  it("validates ApiErrorEnvelope and extracts human-readable error messages", () => {
    const simpleErr: ApiErrorEnvelope = { detail: "Invalid credentials" };
    const serverErr: ApiErrorEnvelope = { detail: "Internal Server Error", request_id: "req-abc-123", status: 500 };
    const validationErr: ApiErrorEnvelope = {
      detail: [
        { type: "missing", loc: ["query", "ticket"], msg: "Field required", input: null },
        { type: "less_than_equal", loc: ["query", "limit"], msg: "Input should be <= 500", input: "999", ctx: { le: 500 } },
      ],
    };

    expect(isApiValidationErrorItem(validationErr.detail[0])).toBe(true);
    expect(isApiValidationErrorItem({ type: "x", loc: [{}], msg: "bad" })).toBe(false);

    expect(isApiErrorEnvelope(simpleErr)).toBe(true);
    expect(isApiErrorEnvelope(serverErr)).toBe(true);
    expect(isApiErrorEnvelope(validationErr)).toBe(true);
    expect(isApiErrorEnvelope({ detail: 123 })).toBe(false);
    expect(isApiErrorEnvelope({ detail: "ok", status: 400.5 })).toBe(false);
    expect(isApiErrorEnvelope(null)).toBe(false);

    expect(extractApiErrorMessage(simpleErr)).toBe("Invalid credentials");
    expect(extractApiErrorMessage(serverErr)).toBe("Internal Server Error");
    expect(extractApiErrorMessage(validationErr)).toBe("ticket: Field required; limit: Input should be <= 500");
    expect(extractApiErrorMessage({ detail: "   " }, "Fallback")).toBe("Fallback");
    expect(extractApiErrorMessage(new Error("Network down"))).toBe("Network down");
    expect(extractApiErrorMessage("  Plain text error  ")).toBe("Plain text error");
    expect(extractApiErrorMessage(undefined, "Default error")).toBe("Default error");
  });
});
