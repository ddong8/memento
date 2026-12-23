import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import type { Settings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  fileSignatureOk,
  mediaSignatureOk,
  shareFileSignatureOk,
  signMediaLinksInText,
  signSharedDeviceLinksInText,
  videoSignatureOk,
} from "../src/services/storage";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "share-device-media-test-secret-0123456789";

function makeSettings(): Settings {
  return {
    databaseUrl: "postgres://test:test@localhost:5432/test",
    redisUrl: "",
    secretKey: SECRET,
    storageDir: "/tmp/memento-share-media-test",
    s3Endpoint: "",
    s3Bucket: "",
    s3AccessKey: "",
    s3SecretKey: "",
    s3Region: "us-east-1",
    s3PublicUrl: "",
    corsAllowOriginRegex: "",
    remoteExec: true,
    singleUserMode: false,
    autoApproveUsers: true,
    maxAttachmentMb: 500,
    studioFilmkitUrl: "",
    studioFilmkitToken: "",
    wechatAppId: "",
    wechatAppSecret: "",
    githubClientId: "",
    githubClientSecret: "",
    googleClientId: "",
    googleClientSecret: "",
    publicBaseUrl: "https://mem.ihasy.com",
    cookieSecure: false,
    allowLocalSubnets: false,
    llmBaseUrl: "",
    llmApiKey: "",
    llmModel: "",
    embeddingUrl: "",
  } as unknown as Settings;
}

function makeQueueDb(queue: unknown[][]): Db {
  let idx = 0;
  const next = () => {
    const val = idx < queue.length ? queue[idx]! : [];
    idx += 1;
    return Promise.resolve(val);
  };
  const chain = (): unknown => {
    const p = {
      from: () => chain(),
      where: () => chain(),
      orderBy: () => chain(),
      limit: () => next(),
      values: () => next(),
      set: () => chain(),
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => next().then(resolve, reject),
    };
    return p;
  };
  return {
    select: () => chain(),
    insert: () => chain(),
    update: () => chain(),
    delete: () => chain(),
  } as unknown as Db;
}

function makeUser(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "owner@example.com",
    name: "Owner",
    role: "owner",
    status: "active",
    tokenVersion: 1,
    collectorToken: "col-owner",
    avatarUrl: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("share media & device file signing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("signs embedded /api/media/image, /api/media/video, and /api/media/file links in text", () => {
    const now = 1_800_000_000;
    const input = [
      "![pic](/api/media/image/u/111/demo.png)",
      "[clip](/api/media/video/u/111/clip.mp4)",
      "[doc](/api/media/file/u/111/report.pdf)",
    ].join("\n");
    const out = signMediaLinksInText(input, SECRET, now);

    const imgMatch = /\/api\/media\/image\/(u\/111\/demo\.png)\?exp=(\d+)&sig=([0-9a-f]+)/.exec(out);
    const vidMatch = /\/api\/media\/video\/(u\/111\/clip\.mp4)\?exp=(\d+)&sig=([0-9a-f]+)/.exec(out);
    const fileMatch = /\/api\/media\/file\/(u\/111\/report\.pdf)\?exp=(\d+)&sig=([0-9a-f]+)/.exec(out);

    expect(imgMatch).not.toBeNull();
    expect(vidMatch).not.toBeNull();
    expect(fileMatch).not.toBeNull();
    expect(mediaSignatureOk(SECRET, imgMatch![1]!, Number(imgMatch![2]!), imgMatch![3]!, now)).toBe(true);
    expect(videoSignatureOk(SECRET, vidMatch![1]!, Number(vidMatch![2]!), vidMatch![3]!, now)).toBe(true);
    expect(fileSignatureOk(SECRET, fileMatch![1]!, Number(fileMatch![2]!), fileMatch![3]!, now)).toBe(true);
  });

  it("rewrites & HMAC-signs local image/artifact paths while skipping code blocks, source code & sensitive files", () => {
    const now = 1_800_000_000;
    const shareToken = "pubtok_chart_001";
    const md = [
      "![总览](/Users/alice/.gemini/brain/token_usage.png)",
      "![空格与括号](/Users/alice/my dir/chart (1).png \"图表标题\")",
      "![Win 图](C:\\Users\\Alice\\plot.webp)",
      "[报告](file:///Users/alice/reports/summary.pdf)",
      "![自动设备](/api/devices/auto/files/stream/auto.jpg?path=%2FUsers%2Falice%2Fauto.jpg)",
      // Must NOT sign code spans / fenced blocks:
      "`![inline](/Users/alice/inline.png)`",
      "```markdown",
      "![fenced](/Users/alice/fenced.png)",
      "```",
      // Must NOT sign source code, configs, or sensitive paths:
      "[代码](file:///Users/alice/dev/app/main.ts#L10-L20)",
      "[配置](/Users/alice/.env)",
      "[私钥](/Users/alice/.ssh/id_rsa)",
      "[凭据](/Users/alice/secrets/notes.txt)",
      "[穿透](/Users/alice/../../etc/passwd.txt)",
    ].join("\n");

    const signed = signSharedDeviceLinksInText(md, {
      secretKey: SECRET,
      shareToken,
      now,
      resolveDeviceId: (cleanPath) => (cleanPath.startsWith("C:/") ? "dev-win" : "dev-mac"),
    });

    // 1) POSIX image rewritten and signature valid
    const m1 = /!\[总览\]\(\/api\/devices\/dev-mac\/files\/stream\/token_usage\.png\?([^)]+)\)/.exec(signed);
    expect(m1).not.toBeNull();
    const q1 = new URLSearchParams(m1![1]!);
    expect(q1.get("path")).toBe("/Users/alice/.gemini/brain/token_usage.png");
    expect(q1.get("share_token")).toBe(shareToken);
    expect(
      shareFileSignatureOk(SECRET, shareToken, "dev-mac", q1.get("path")!, Number(q1.get("file_exp")), q1.get("file_sig"), now),
    ).toBe(true);

    // 2) Spaces, parentheses, and Markdown title preserved
    expect(signed).toContain('![空格与括号](/api/devices/dev-mac/files/stream/chart%20(1).png?path=%2FUsers%2Falice%2Fmy%20dir%2Fchart%20(1).png&share_token=pubtok_chart_001&');
    expect(signed).toContain(' "图表标题")');

    // 3) Windows path routed to Windows device & normalized
    const mWin = /!\[Win 图\]\(\/api\/devices\/dev-win\/files\/stream\/plot\.webp\?([^)]+)\)/.exec(signed);
    expect(mWin).not.toBeNull();
    expect(new URLSearchParams(mWin![1]!).get("path")).toBe("C:/Users/Alice/plot.webp");

    // 4) PDF file:// link signed
    expect(signed).toContain("[报告](/api/devices/dev-mac/files/stream/summary.pdf?path=%2FUsers%2Falice%2Freports%2Fsummary.pdf&share_token=pubtok_chart_001&");

    // 5) /api/devices/auto rewritten to concrete device + signed
    expect(signed).toContain("![自动设备](/api/devices/dev-mac/files/stream/auto.jpg?path=%2FUsers%2Falice%2Fauto.jpg&share_token=pubtok_chart_001&");

    // 6) Code spans, fenced blocks, source code, and sensitive files stay untouched
    expect(signed).toContain("`![inline](/Users/alice/inline.png)`");
    expect(signed).toContain("![fenced](/Users/alice/fenced.png)");
    expect(signed).toContain("[代码](file:///Users/alice/dev/app/main.ts#L10-L20)");
    expect(signed).toContain("[配置](/Users/alice/.env)");
    expect(signed).toContain("[私钥](/Users/alice/.ssh/id_rsa)");
    expect(signed).toContain("[凭据](/Users/alice/secrets/notes.txt)");
    expect(signed).toContain("[穿透](/Users/alice/../../etc/passwd.txt)");
  });

  it("GET /api/share/public/:token/data signs turn device images and streams them to anonymous, logged-in User B, and directed recipients", async () => {
    const owner = makeUser({ id: "11111111-1111-4111-8111-111111111111", email: "alice@example.com", name: "Alice" });
    const visitorB = makeUser({ id: "22222222-2222-4222-8222-222222222222", email: "bob@example.com", name: "Bob", role: "viewer" });
    const outsiderC = makeUser({ id: "33333333-3333-4333-8333-333333333333", email: "carol@example.com", name: "Carol", role: "viewer" });
    const convId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const machine = {
      id: "44444444-4444-4444-8444-444444444444",
      name: "Alice-MacBook (Darwin)",
      collectorTokenHash: "memento-mac-hash-1",
      userId: owner.id,
      isArchived: false,
      mergedInto: null,
      lastHeartbeat: new Date().toISOString(),
    };
    const publicShareRow = {
      id: "55555555-5555-4555-8555-555555555555",
      token: "pub_chart_tok_123",
      kind: "conversation",
      targetId: `${convId}:1`,
      ownerUserId: owner.id,
      targetUserId: null,
      title: "Token 消耗总览",
      expiresAt: null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
    };
    const askConvRow = {
      id: convId,
      userId: owner.id,
      title: "Token 消耗总览",
      turnsStorage: "table",
      messageCount: 2,
      deviceId: null,
      cwd: null,
      config: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const turnRows = [
      {
        conversationId: convId,
        payload: {
          role: "user",
          content: "画一张总览图",
          thinking: null,
          images: [],
          attachments: [],
          toolCalls: [{ name: "run_agent", args: { device_id: "memento-mac-hash-1" } }],
          sources: [],
          created_at: new Date().toISOString(),
        },
      },
      {
        conversationId: convId,
        payload: {
          role: "assistant",
          content: "![总览图](/Users/alice/.gemini/brain/token_usage_dashboard.png)",
          thinking: null,
          images: [],
          attachments: [],
          toolCalls: [],
          sources: [],
          created_at: new Date().toISOString(),
        },
      },
    ];

    const settings = makeSettings();
    // 1) /api/share/public/:token/data returns signed device stream URL (resolving device from earlier turn even on partial share)
    const shareDataDb = makeQueueDb([
      [publicShareRow], // loadActiveShare
      [owner],          // ownerRow
      [askConvRow],     // askConversations
      turnRows,         // loadTurnsMapForConversations -> ask_conversation_turns
      [machine],        // loadOwnerMachinesForShare
    ]);
    const shareApp = createApp({ settings, db: shareDataDb, redis: () => null });
    const dataRes = await shareApp.request("/api/share/public/pub_chart_tok_123/data");
    expect(dataRes.status).toBe(200);
    const dataBody = (await dataRes.json()) as {
      kind: string;
      data: { conversations: Array<{ turns: Array<{ content: string }> }> };
    };
    const content = dataBody.data.conversations[0]!.turns[0]!.content;
    const urlMatch = /!\[总览图\]\((\/api\/devices\/memento-mac-hash-1\/files\/stream\/token_usage_dashboard\.png\?[^)]+)\)/.exec(content);
    expect(urlMatch).not.toBeNull();
    const signedUrl = urlMatch![1]!;

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "requestFileStat").mockResolvedValue({ exists: true, size: pngBytes.length });
    vi.spyOn(wsManager, "requestFileChunk").mockResolvedValue(pngBytes);

    // 2) Anonymous visitor fetches the signed URL -> 200 image/png
    const anonDb = makeQueueDb([
      [publicShareRow], // shareLinks lookup
      [owner],          // owner lookup
      [machine],        // findMachineByIdOrHash
      [{ id: machine.id }], // userMachineIds
    ]);
    const anonApp = createApp({ settings, db: anonDb, redis: () => null });
    const anonRes = await anonApp.request(signedUrl);
    expect(anonRes.status).toBe(200);
    expect(anonRes.headers.get("content-type")).toContain("image/png");
    expect(Buffer.from(await anonRes.arrayBuffer())).toEqual(pngBytes);

    // 3) Logged-in User B (different account!) fetches the SAME signed public share URL -> 200 (not 403!)
    const visitorBJwt = await createAccessToken(visitorB.id, visitorB.role, SECRET, 60);
    const userBDb = makeQueueDb([
      [visitorB],       // optionalUser
      [publicShareRow], // shareLinks lookup
      [owner],          // owner lookup
      [machine],        // findMachineByIdOrHash
      [{ id: machine.id }], // userMachineIds
    ]);
    const userBApp = createApp({ settings, db: userBDb, redis: () => null });
    const userBRes = await userBApp.request(signedUrl, {
      headers: { authorization: `Bearer ${visitorBJwt}` },
    });
    expect(userBRes.status).toBe(200);
    expect(Buffer.from(await userBRes.arrayBuffer())).toEqual(pngBytes);

    // 4) Directed share (targetUserId = User B): User B gets 200, outsider User C gets 403, anonymous gets 403
    const directedShareRow = { ...publicShareRow, targetUserId: visitorB.id };
    const directedOkDb = makeQueueDb([
      [visitorB],
      [directedShareRow],
      [owner],
      [machine],
      [{ id: machine.id }],
    ]);
    const directedOkApp = createApp({ settings, db: directedOkDb, redis: () => null });
    expect((await directedOkApp.request(signedUrl, { headers: { authorization: `Bearer ${visitorBJwt}` } })).status).toBe(200);

    const outsiderCJwt = await createAccessToken(outsiderC.id, outsiderC.role, SECRET, 60);
    const directedOutsiderDb = makeQueueDb([[outsiderC], [directedShareRow]]);
    const directedOutsiderApp = createApp({ settings, db: directedOutsiderDb, redis: () => null });
    expect((await directedOutsiderApp.request(signedUrl, { headers: { authorization: `Bearer ${outsiderCJwt}` } })).status).toBe(403);

    const directedAnonDb = makeQueueDb([[directedShareRow]]);
    const directedAnonApp = createApp({ settings, db: directedAnonDb, redis: () => null });
    expect((await directedAnonApp.request(signedUrl)).status).toBe(403);
  });
});
