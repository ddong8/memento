import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { tools } from "../src/db/pulled/schema";
import { clearDeviceReportsForTests, recordOwner, setDeviceCapabilities } from "../src/services/device-reports";
import { cleanSourcePath } from "../src/services/ingest-service";
import { subscribeStream } from "../src/services/sse";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

// "登录进来后检测不到agent工具，和找不到项目目录" (2026-12-08):
// 1. Fresh standalone Postgres starts with 0 rows in `tools`. `ensureProject` previously omitted `ensureTool`,
//    so every project insert in `POST /api/ingest/discovery` and `GET /api/projects` hit `projects_tool_id_fkey`
//    and failed silently, leaving the project list empty until conversation files finished uploading.
// 2. `cleanSourcePath` used ASCII-only `[a-zA-Z0-9_.-]+`, truncating Windows paths with Chinese chars or spaces.
// 3. `GET /api/devices` only populated `tools` from ingested `documents`, hiding discovered tools and live CLI
//    capabilities right after first sign-in.
describe("cleanSourcePath Unicode & space preservation", () => {
  it("preserves Chinese characters and spaces in Windows and POSIX project paths", () => {
    expect(cleanSourcePath("C:\\Users\\张三\\Desktop\\我的项目")).toBe("C:/Users/张三/Desktop/我的项目");
    expect(cleanSourcePath("D:\\My Projects\\api-server\\")).toBe("D:/My Projects/api-server");
    expect(cleanSourcePath("/Users/alice/工作区/my app")).toBe("/Users/alice/工作区/my app");
    expect(cleanSourcePath('"/Users/alice/my repo", extra')).toBe("/Users/alice/my repo");
  });
});

describe.skipIf(!TEST_DB)("fresh standalone discovery & device tools (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  const deviceId = "win-standalone-dev-001";

  beforeAll(async () => {
    clearDeviceReportsForTests();
    ctx = await setupApp();
    // Intentionally leave `tools` table completely empty (exact state of fresh standalone DB).
    user = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
  });

  afterAll(async () => {
    clearDeviceReportsForTests();
    await ctx?.sql.end();
  });

  it("auto-seeds tools on fresh DB so discovery projects with Chinese/space Windows paths appear immediately and emits device_discovery", async () => {
    // Confirm `tools` starts empty
    expect(await ctx.db.select().from(tools)).toHaveLength(0);

    const sseAbort = new AbortController();
    const sseStream = subscribeStream(user.id, null, sseAbort.signal);
    const reader = sseStream.getReader();
    const decoder = new TextDecoder();
    // Drain initial keepalive chunk
    await reader.read();

    const hb = await ctx.app.request(
      "/api/ingest/heartbeat",
      json(
        {
          device_name: "COLLEAGUE-PC (Windows)",
          device_id: deviceId,
          collector_version: "1.0.192",
        },
        { "x-collector-token": user.collectorToken! },
      ),
    );
    expect(hb.status).toBe(200);

    const disc = await ctx.app.request(
      "/api/ingest/discovery",
      json(
        {
          device_name: "COLLEAGUE-PC (Windows)",
          device_id: deviceId,
          tools: {
            claude_code: {
              root: "C:\\Users\\张三\\.claude",
              projects: [
                { name: "我的项目", path: "C:\\Users\\张三\\Desktop\\我的项目" },
              ],
            },
            codex: {
              root: "C:\\Users\\张三\\.codex",
              projects: [
                { name: "api-server", path: "D:\\My Projects\\api-server" },
              ],
            },
            workspace: {
              root: "D:\\dev",
              projects: [
                { name: "local-repo", path: "D:\\dev\\local-repo" },
              ],
            },
          },
        },
        { "x-collector-token": user.collectorToken! },
      ),
    );
    expect(disc.status).toBe(200);

    // Must publish tenant-scoped SSE `device_discovery`
    let sseText = "";
    for (let i = 0; i < 4 && !sseText.includes("event: device_discovery"); i++) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 500)),
      ]);
      if (next.done || !next.value) break;
      sseText += decoder.decode(next.value, { stream: true });
    }
    sseAbort.abort();
    expect(sseText).toContain("event: device_discovery");
    expect(sseText).toContain(deviceId);

    // `tools` table must now contain all discovered tools
    const seededTools = (await ctx.db.select().from(tools)).map((t) => t.id);
    expect(seededTools).toEqual(expect.arrayContaining(["claude_code", "codex", "workspace"]));

    // `GET /api/projects` must immediately return all 3 discovered projects with full paths
    const projRes = await ctx.app.request(`/api/projects?device_id=${deviceId}`, { headers: auth });
    expect(projRes.status).toBe(200);
    const projList = (await projRes.json()) as Array<{ title: string; tool_id: string; source_path: string }>;
    expect(projList.length).toBeGreaterThanOrEqual(3);
    expect(projList).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool_id: "claude_code", source_path: "C:/Users/张三/Desktop/我的项目" }),
        expect.objectContaining({ tool_id: "codex", source_path: "D:/My Projects/api-server" }),
        expect.objectContaining({ tool_id: "workspace", source_path: "D:/dev/local-repo" }),
      ]),
    );

    // `GET /api/devices` must expose discovered tools + live WS capabilities (excluding workspace/environment)
    // even when 0 conversation documents have been uploaded yet.
    recordOwner([deviceId, "COLLEAGUE-PC (Windows)"], user.id);
    setDeviceCapabilities([deviceId, "COLLEAGUE-PC (Windows)"], {
      claude: { path: "C:\\Users\\张三\\AppData\\Roaming\\npm\\claude.cmd" },
      workbuddy: { path: "C:\\Users\\张三\\.workbuddy\\bin\\workbuddy_cli.mjs" },
      opencode: { protocol: "acp", path: "C:\\Users\\张三\\.opencode\\bin\\opencode.exe" },
      environment: { features: ["agent_login"] },
    });

    const devRes = await ctx.app.request("/api/devices", { headers: auth });
    expect(devRes.status).toBe(200);
    const devList = (await devRes.json()) as Array<{ device_id: string; tools: string[]; acp_agents?: string[]; agent_login?: boolean }>;
    const pc = devList.find((d) => d.device_id === deviceId);
    expect(pc).toBeDefined();
    expect(pc!.tools).toEqual(expect.arrayContaining(["claude_code", "codex", "workbuddy", "opencode"]));
    expect(pc!.tools).not.toContain("workspace");
    expect(pc!.tools).not.toContain("environment");
    expect(pc!.acp_agents).toContain("opencode");
    expect(pc!.agent_login).toBe(true);

    // Verify tool row exists in Postgres for workspace with Chinese display name
    const [wsTool] = await ctx.db.select().from(tools).where(eq(tools.id, "workspace"));
    expect(wsTool?.displayName).toBe("本地项目");
  });
});
