import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";

import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { createAccessToken } from "../src/auth/jwt";
import { l1ClearForTests } from "../src/cache";
import { machines } from "../src/db/pulled/schema";
import { attachDeviceWebSocket } from "../src/routes/tasks";
import { addUser, setupApp, TEST_DB } from "./helpers";

interface SsePacket {
  event: string;
  data: { type?: string; data?: Record<string, unknown> };
}

function openSseReader(url: string, token: string) {
  const ctrl = new AbortController();
  const events: SsePacket[] = [];
  const waiters: (() => void)[] = [];
  const notify = () => {
    while (waiters.length) waiters.shift()!();
  };

  const ready = (async () => {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE failed: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let opened = false;
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let sep: number;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            const evLine = block.split("\n").find((l) => l.startsWith("event:"));
            const dataLines = block
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (!dataLines) continue;
            try {
              const parsed = JSON.parse(dataLines) as { type?: string; data?: Record<string, unknown> };
              events.push({ event: evLine ? evLine.slice(6).trim() : parsed.type ?? "", data: parsed });
              if (!opened) opened = true;
              notify();
            } catch {
              /* skip malformed */
            }
          }
        }
      } catch {
        /* aborted */
      }
    })();
    // Wait for initial keepalive frame so the subscriber is definitely registered
    const deadline = Date.now() + 5_000;
    while (!events.length && Date.now() < deadline) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, 50);
        waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  })();

  const waitFor = async (predicate: (p: SsePacket) => boolean, timeoutMs = 4_000): Promise<SsePacket> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = events.find(predicate);
      if (hit) return hit;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for SSE event; got: ${JSON.stringify(events)}`);
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 50);
        waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  };

  return {
    ready,
    events,
    waitFor,
    close: () => ctrl.abort(),
  };
}

// "从单机版切换到官方云服务版后，首次登录，本机的设备显示不在线" (2026-12-05):
// Right after login, GET /api/devices cached the local machine as online: false (while other cloud devices
// were already online). When the local daemon sent heartbeat + connected device_ws seconds later, neither
// invalidated devices:list cache nor pushed an SSE device_status event.
describe.skipIf(!TEST_DB)("device live status cache busting & SSE push (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let server: HttpServer;
  let base: string;
  const sockets: WebSocket[] = [];
  const sseStreams: { close: () => void }[] = [];

  beforeAll(async () => {
    l1ClearForTests();
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1", MEMENTO_ADMIN_SCOPE: "own" });
    server = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 }) as HttpServer;
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    attachDeviceWebSocket(server, { settings: ctx.settings, db: ctx.db, redis: () => null } as never);
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const s of sseStreams) s.close();
    for (const s of sockets) s.terminate();
    await new Promise<void>((r) => server?.close(() => r()));
    await ctx?.sql.end();
  });

  it("busts /api/devices cache and pushes device_status on offline->online heartbeat, WS connect/disconnect, and agent_quotas without leaking across users", async () => {
    const owner = await addUser(ctx.db, { role: "owner" });
    const other = await addUser(ctx.db, { role: "member" });
    const ownerJwt = await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60);
    const otherJwt = await createAccessToken(other.id, other.role, ctx.settings.secretKey, 60);

    // Seed: another cloud device is already online, while this computer was last seen 15 min ago (offline)
    await ctx.db.insert(machines).values([
      {
        id: crypto.randomUUID(),
        name: "vps3 (Linux)",
        collectorTokenHash: "cloud-vps-online",
        userId: owner.id,
        lastHeartbeat: new Date().toISOString(),
      },
      {
        id: crypto.randomUUID(),
        name: "MyMacBook.local (Darwin)",
        collectorTokenHash: "local-mac-dev",
        userId: owner.id,
        lastHeartbeat: new Date(Date.now() - 15 * 60_000).toISOString(),
      },
    ]);

    // 1) Initial GET /api/devices right after login caches local-mac-dev as online: false
    const firstList = (await (
      await fetch(`http://${base}/api/devices`, { headers: { authorization: `Bearer ${ownerJwt}` } })
    ).json()) as Array<{ device_id: string; online: boolean }>;
    expect(firstList.find((d) => d.device_id === "cloud-vps-online")?.online).toBe(true);
    expect(firstList.find((d) => d.device_id === "local-mac-dev")?.online).toBe(false);

    // Subscribe both owner and another user to SSE
    const ownerSse = openSseReader(`http://${base}/api/events/stream`, ownerJwt);
    const otherSse = openSseReader(`http://${base}/api/events/stream`, otherJwt);
    sseStreams.push(ownerSse, otherSse);
    await Promise.all([ownerSse.ready, otherSse.ready]);

    // 2) Local daemon sends its first heartbeat after switching to cloud server
    const devHeaders = {
      "x-collector-token": owner.collectorToken!,
      "x-device-id": "local-mac-dev",
      "x-device-name": "MyMacBook.local (Darwin)",
      "x-device-platform": "Darwin",
      "content-type": "application/json",
    };
    const hbRes = await fetch(`http://${base}/api/ingest/heartbeat`, { method: "POST", headers: devHeaders, body: "{}" });
    expect(hbRes.status).toBe(200);
    const hbBody = (await hbRes.json()) as { remote_exec_key?: string };
    expect(hbBody.remote_exec_key).toBeTruthy();

    // SSE pushes device_status { online: true } immediately, and GET /api/devices cache is already busted!
    const hbEv = await ownerSse.waitFor(
      (p) => p.event === "device_status" && p.data.data?.device_id === "local-mac-dev" && p.data.data?.online === true,
    );
    expect(hbEv.data.data?.name).toBe("MyMacBook.local (Darwin)");

    const secondList = (await (
      await fetch(`http://${base}/api/devices`, { headers: { authorization: `Bearer ${ownerJwt}` } })
    ).json()) as Array<{ device_id: string; online: boolean }>;
    expect(secondList.find((d) => d.device_id === "local-mac-dev")?.online).toBe(true);

    // 3) Routine subsequent heartbeat while already online does NOT spam another device_status event
    const countBeforeRoutine = ownerSse.events.filter((e) => e.event === "device_status").length;
    const hbRoutine = await fetch(`http://${base}/api/ingest/heartbeat`, { method: "POST", headers: devHeaders, body: "{}" });
    expect(hbRoutine.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect(ownerSse.events.filter((e) => e.event === "device_status").length).toBe(countBeforeRoutine);

    // 4) Local daemon connects device_ws -> pushes device_status { online: true, ws: true } and quotas report online
    const ws = new WebSocket(`ws://${base}/api/tasks/ws/local-mac-dev`, {
      headers: { "x-collector-token": owner.collectorToken!, "x-remote-exec-key": hbBody.remote_exec_key! },
    });
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("message", () => resolve());
      ws.once("error", reject);
    });

    await ownerSse.waitFor(
      (p) => p.event === "device_status" && p.data.data?.device_id === "local-mac-dev" && p.data.data?.ws === true && p.data.data?.online === true,
    );

    // 5) Daemon sends agent_quotas -> pushes device_quotas SSE event and /api/agent/quotas reports device_online: true
    ws.send(
      JSON.stringify({
        type: "agent_quotas",
        quotas: {
          tools: {
            claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 88 },
          },
        },
      }),
    );
    await ownerSse.waitFor((p) => p.event === "device_quotas" && p.data.data?.device_id === "local-mac-dev");

    const quotasRes = (await (
      await fetch(`http://${base}/api/agent/quotas?device_id=local-mac-dev`, {
        headers: { authorization: `Bearer ${ownerJwt}` },
      })
    ).json()) as { device_online?: boolean; tools?: { claude_code?: { remaining_percent?: number } } };
    expect(quotasRes.device_online).toBe(true);
    expect(quotasRes.tools?.claude_code?.remaining_percent).toBe(88);

    // 6) WS disconnect pushes device_status { online: false, ws: false }
    ws.close();
    await ownerSse.waitFor(
      (p) => p.event === "device_status" && p.data.data?.device_id === "local-mac-dev" && p.data.data?.ws === false && p.data.data?.online === false,
    );

    // 7) Tenant isolation: other user never received owner's device_status or device_quotas events
    expect(otherSse.events.filter((e) => e.event === "device_status" || e.event === "device_quotas")).toHaveLength(0);
  }, 30_000);
});
