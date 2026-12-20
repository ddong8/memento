import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations, deviceTasks, documents, machines, projects, tools } from "../src/db/pulled/schema";
import {
  isConversationTopologyLocked,
  sanitizeLockedConversationPatch,
} from "../src/services/ask-store/config-and-session";
import { addUser, setupApp, TEST_DB } from "./helpers";

describe("R-CONFIG-LOCK server-side topology guard (unit)", () => {
  it("enforces R-CONFIG-LOCK in sanitizeLockedConversationPatch: blocks mutating device/cwd/project/session on started conversations while allowing missing-field fills, model/effort, and explicit provider_switch", () => {
    const lockedFilmkitConv = {
      messageCount: 32,
      deviceId: "memento-mac-mini",
      cwd: "/Users/haixingdong/dev/filmkit",
      config: {
        execution_mode: "antigravity",
        project_id: "proj-filmkit",
        session_id: "a4a7f9c5-6ebe-4320-b86a-e92697a15efa",
        agent_session_id: "a4a7f9c5-6ebe-4320-b86a-e92697a15efa",
        document_id: "83622846-56aa-4d16-93eb-127b7ce3e996",
        model: "gemini-4-neon-xhigh",
      },
    };
    expect(isConversationTopologyLocked(lockedFilmkitConv)).toBe(true);

    // Reproduces the exact production bug: dirty post-stream PATCH trying to overwrite Mac/filmkit
    // with Windows/easywork-copilot and clear session_id to ""
    const blocked = sanitizeLockedConversationPatch(lockedFilmkitConv, {
      deviceId: "memento-win-pc",
      cwd: "D:/dev/2026/0123/favorite_chat/easywork-copilot",
      configDelta: {
        project_id: "proj-easywork",
        session_id: "",
        execution_mode: "codex",
        model: "gemini-4-neon-high",
        effort: "medium",
      },
    });
    expect(blocked.deviceId).toBeUndefined();
    expect(blocked.cwd).toBeUndefined();
    expect(blocked.configDelta).toEqual({ model: "gemini-4-neon-high", effort: "medium" });
    expect(blocked.blockedFields).toEqual(
      expect.arrayContaining(["device_id", "cwd", "project_id", "execution_mode", "session_id"]),
    );

    // Unlocked blank draft (0 turns, no bound agent_session_id or document_id) remains freely editable
    const blankDraft = {
      messageCount: 0,
      deviceId: "memento-mac-mini",
      cwd: "/old",
      config: { execution_mode: "claude", session_id: "draft-sid", project_id: "old-proj" },
    };
    expect(isConversationTopologyLocked(blankDraft)).toBe(false);
    const allowedDraft = sanitizeLockedConversationPatch(blankDraft, {
      deviceId: "memento-win-pc",
      cwd: "",
      configDelta: { project_id: "", session_id: "" },
    });
    expect(allowedDraft.blockedFields).toEqual([]);
    expect(allowedDraft.deviceId).toBe("memento-win-pc");
    expect(allowedDraft.cwd).toBe("");
    expect(allowedDraft.configDelta).toEqual({ project_id: "", session_id: "" });

    // Filling previously missing fields on a started conversation (e.g. device_id was "auto", cwd/project_id empty) is permitted
    const incompleteStarted = {
      messageCount: 2,
      deviceId: "auto",
      cwd: null,
      config: { execution_mode: "ai" },
    };
    const filled = sanitizeLockedConversationPatch(incompleteStarted, {
      deviceId: "memento-mac-mini",
      cwd: "/Users/haixingdong/dev/filmkit",
      configDelta: { execution_mode: "antigravity", project_id: "proj-filmkit", session_id: "a4a7f9c5-6ebe-4320-b86a-e92697a15efa" },
    });
    expect(filled.blockedFields).toEqual([]);
    expect(filled.deviceId).toBe("memento-mac-mini");
    expect(filled.cwd).toBe("/Users/haixingdong/dev/filmkit");
    expect(filled.configDelta).toMatchObject({ execution_mode: "antigravity", project_id: "proj-filmkit" });

    // Explicit in-thread provider switch is permitted when allowProviderSwitch is true
    const switched = sanitizeLockedConversationPatch(
      lockedFilmkitConv,
      {
        deviceId: "memento-win-pc",
        configDelta: { execution_mode: "codex", session_id: "" },
      },
      { allowProviderSwitch: true },
    );
    expect(switched.blockedFields).toEqual([]);
    expect(switched.deviceId).toBe("memento-win-pc");
    expect(switched.configDelta).toEqual({ execution_mode: "codex", session_id: "" });
  });
});

describe.skipIf(!TEST_DB)("R-CONFIG-LOCK server PATCH guard & document binding self-healing (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;

  beforeAll(async () => {
    ctx = await setupApp();
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("rejects locked topology mutations via PATCH /api/ask/conversations/:id and heals drifted bindings from linked document & device_tasks on GET", async () => {
    const user = await addUser(ctx.db);
    const token = await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60);
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    await ctx.db
      .insert(tools)
      .values([
        { id: "antigravity", displayName: "Antigravity", totalFiles: 0, totalSizeBytes: 0 },
        { id: "codex", displayName: "Codex", totalFiles: 0, totalSizeBytes: 0 },
      ])
      .onConflictDoNothing();

    const macId = crypto.randomUUID();
    const winId = crypto.randomUUID();
    await ctx.db.insert(machines).values([
      { id: macId, userId: user.id, name: "haixingdeMac-mini.local (Darwin)", collectorTokenHash: "tok-mac-mini" },
      { id: winId, userId: user.id, name: "DESKTOP-WIN (Windows)", collectorTokenHash: "tok-win-pc" },
    ]);

    const filmkitProjId = crypto.randomUUID();
    const easyworkProjId = crypto.randomUUID();
    const elnProjId = crypto.randomUUID();
    await ctx.db.insert(projects).values([
      {
        id: filmkitProjId,
        slug: "antigravity/filmkit",
        title: "filmkit",
        toolId: "antigravity",
        sourcePath: "/Users/haixingdong/dev/filmkit",
        visibility: "private",
      },
      {
        id: easyworkProjId,
        slug: "codex/easywork-copilot",
        title: "easywork-copilot",
        toolId: "codex",
        sourcePath: "D:/dev/2026/0123/favorite_chat/easywork-copilot",
        visibility: "private",
      },
      {
        id: elnProjId,
        slug: "antigravity/aiphacas-eln",
        title: "aiphacas-eln",
        toolId: "antigravity",
        sourcePath: "D:/dev/2026/1016/aiphacas-eln",
        visibility: "private",
      },
    ]);

    const sid = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: docId,
      machineId: macId,
      projectId: filmkitProjId,
      toolId: "antigravity",
      category: "conversation",
      relativePath: `antigravity/brain/${sid}/transcript.jsonl`,
      title: "filmkit 优化",
      contentType: "jsonl",
      contentHash: "hash-filmkit-1",
      fileSizeBytes: 128,
      metadata: { session_id: sid },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });

    await ctx.db.insert(deviceTasks).values({
      id: crypto.randomUUID(),
      userId: user.id,
      deviceId: "tok-mac-mini",
      machineId: macId,
      action: "agent",
      status: "succeeded",
      sessionId: sid,
      timeoutSeconds: 600,
      payload: {
        conversation_id: convId,
        cwd: "/Users/haixingdong/dev/filmkit",
        project_id: filmkitProjId,
        binary: "agy",
      },
    });

    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: user.id,
      title: "filmkit 优化",
      deviceId: "tok-mac-mini",
      cwd: "/Users/haixingdong/dev/filmkit",
      messageCount: 10,
      turns: [],
      config: {
        execution_mode: "antigravity",
        project_id: filmkitProjId,
        session_id: sid,
        agent_session_id: sid,
        document_id: docId,
        model: "gemini-4-neon-xhigh",
      },
    });

    // 1) Dirty PATCH trying to hijack locked conversation onto Windows / easywork-copilot is ignored
    const dirtyPatchRes = await ctx.app.request(`/api/ask/conversations/${convId}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({
        device_id: "tok-win-pc",
        cwd: "D:/dev/2026/0123/favorite_chat/easywork-copilot",
        project_id: easyworkProjId,
        session_id: "",
        execution_mode: "codex",
        model: "gemini-4-neon-high",
      }),
    });
    expect(dirtyPatchRes.status).toBe(200);
    const [afterPatch] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId)).limit(1);
    expect(afterPatch?.deviceId).toBe("tok-mac-mini");
    expect(afterPatch?.cwd).toBe("/Users/haixingdong/dev/filmkit");
    expect((afterPatch?.config as Record<string, unknown>)?.project_id).toBe(filmkitProjId);
    expect((afterPatch?.config as Record<string, unknown>)?.session_id).toBe(sid);
    expect((afterPatch?.config as Record<string, unknown>)?.execution_mode).toBe("antigravity");
    // Model change is allowed even when locked
    expect((afterPatch?.config as Record<string, unknown>)?.model).toBe("gemini-4-neon-high");

    // 2) Simulate already-drifted historical row in DB -> GET heals it from bound document & device_tasks
    await ctx.db
      .update(askConversations)
      .set({
        deviceId: "tok-win-pc",
        cwd: "D:/dev/2026/0123/favorite_chat/easywork-copilot",
        config: {
          execution_mode: "antigravity",
          project_id: easyworkProjId,
          session_id: "",
          agent_session_id: sid,
          document_id: docId,
          model: "gemini-4-neon-high",
        },
      })
      .where(eq(askConversations.id, convId));

    const getRes = await ctx.app.request(`/api/ask/conversations/${convId}`, { headers: auth });
    expect(getRes.status).toBe(200);
    const detail = (await getRes.json()) as Record<string, unknown>;
    expect(detail.device_id).toBe("tok-mac-mini");
    expect(detail.cwd).toBe("/Users/haixingdong/dev/filmkit");
    expect(detail.project_id).toBe(filmkitProjId);
    expect(detail.project_title).toBe("filmkit");
    expect(detail.session_id).toBe(sid);

    // Healed binding is persisted back to DB
    const [healedRow] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId)).limit(1);
    expect(healedRow?.deviceId).toBe("tok-mac-mini");
    expect(healedRow?.cwd).toBe("/Users/haixingdong/dev/filmkit");
    expect((healedRow?.config as Record<string, unknown>)?.project_id).toBe(filmkitProjId);
    expect((healedRow?.config as Record<string, unknown>)?.session_id).toBe(sid);

    // 3) Negative guard: when same-tool project_id already matches cwd on the bound device,
    // do NOT overwrite it even if documents.project_id was mis-tagged by sync
    const elnSid = crypto.randomUUID();
    const elnDocId = crypto.randomUUID();
    const elnConvId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: elnDocId,
      machineId: winId,
      projectId: filmkitProjId, // mis-tagged doc project
      toolId: "antigravity",
      category: "conversation",
      relativePath: `antigravity/brain/${elnSid}/transcript.jsonl`,
      title: "ELN 修复",
      contentType: "jsonl",
      contentHash: "hash-eln-1",
      fileSizeBytes: 64,
      metadata: { session_id: elnSid },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(askConversations).values({
      id: elnConvId,
      userId: user.id,
      title: "ELN 修复",
      deviceId: "tok-win-pc",
      cwd: "D:/dev/2026/1016/aiphacas-eln",
      messageCount: 4,
      turns: [],
      config: {
        execution_mode: "antigravity",
        project_id: elnProjId,
        session_id: elnSid,
        agent_session_id: elnSid,
        document_id: elnDocId,
      },
    });
    const elnGetRes = await ctx.app.request(`/api/ask/conversations/${elnConvId}`, { headers: auth });
    expect(elnGetRes.status).toBe(200);
    const elnDetail = (await elnGetRes.json()) as Record<string, unknown>;
    expect(elnDetail.project_id).toBe(elnProjId);
    expect(elnDetail.cwd).toBe("D:/dev/2026/1016/aiphacas-eln");

    // 4) Negative guard: "(Darwin)" contains substring "win" — must NEVER be classified as Windows
    // and must NEVER overwrite a valid POSIX cwd from an older/stray device_task
    const macSafeSid = crypto.randomUUID();
    const macSafeDocId = crypto.randomUUID();
    const macSafeConvId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: macSafeDocId,
      machineId: macId,
      projectId: filmkitProjId,
      toolId: "antigravity",
      category: "conversation",
      relativePath: `antigravity/brain/${macSafeSid}/transcript.jsonl`,
      title: "Mac POSIX 路径保护",
      contentType: "jsonl",
      contentHash: "hash-mac-safe-1",
      fileSizeBytes: 64,
      metadata: { session_id: macSafeSid },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(deviceTasks).values({
      id: crypto.randomUUID(),
      userId: user.id,
      deviceId: "tok-mac-mini",
      machineId: macId,
      action: "agent",
      status: "succeeded",
      sessionId: macSafeSid,
      timeoutSeconds: 600,
      payload: {
        conversation_id: macSafeConvId,
        cwd: "/Users/haixingdong/dev/other-temp-dir",
        binary: "agy",
      },
    });
    await ctx.db.insert(askConversations).values({
      id: macSafeConvId,
      userId: user.id,
      title: "Mac POSIX 路径保护",
      deviceId: "tok-mac-mini",
      cwd: "/Users/haixingdong/dev/filmkit",
      messageCount: 4,
      turns: [],
      config: {
        execution_mode: "antigravity",
        project_id: filmkitProjId,
        session_id: macSafeSid,
        agent_session_id: macSafeSid,
        document_id: macSafeDocId,
      },
    });
    const macSafeRes = await ctx.app.request(`/api/ask/conversations/${macSafeConvId}`, { headers: auth });
    expect(macSafeRes.status).toBe(200);
    const macSafeDetail = (await macSafeRes.json()) as Record<string, unknown>;
    expect(macSafeDetail.cwd).toBe("/Users/haixingdong/dev/filmkit");
  });
});
