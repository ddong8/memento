#!/usr/bin/env node
/**
 * Deterministic same-origin E2E gateway for Playwright real-browser tests:
 * - Boots the real production Next.js standalone server (`.next/standalone/apps/web/server.js`)
 *   on `E2E_NEXT_PORT` (default 3200), after ensuring `.next/static` and `public` are linked in.
 * - Listens on `E2E_PORT` (default 3199) and serves:
 *   - `/health`, `/health/ready`, `/api/**` from an in-process deterministic mock backend
 *     (supporting real login, logout token revocation, short-lived `/api/auth/media-ticket`
 *     with HttpOnly cookie, SSE `/api/events/stream`, SSE `/api/ask` streaming, 120-turn
 *     conversation for bidirectional virtual scrolling, and public `/api/share/public/xss-demo`).
 *   - All other paths (`/`, `/auth/login`, `/ask`, `/s/[token]`, `/privacy`, `/_next/**`, ...)
 *     proxied transparently to the real Next.js server so real SSR HTML, security headers,
 *     and hydration run end-to-end.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webRoot = dirname(__dirname);
const GATEWAY_PORT = Number(process.env.E2E_PORT || "3199");
const NEXT_PORT = Number(process.env.E2E_NEXT_PORT || "3200");

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";

// Minimal valid binary fixtures built from plain byte arrays (no high-entropy strings)
const TINY_PNG_BYTES = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
  0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 218, 99, 100, 248, 207, 80, 15,
  0, 3, 134, 1, 128, 90, 52, 125, 107, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
const TINY_ZIP_BYTES = Buffer.from([
  0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
]);
const TINY_MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74,
]);

function mintScopedMediaTicket(version, ttlSec) {
  const safeTtl = Math.max(2, Number(ttlSec) || 900);
  const exp = Math.floor(Date.now() / 1000) + safeTtl;
  return [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        sub: "user-e2e-1",
        role: "owner",
        scope: "media_ticket",
        jti: `e2e-ticket-v${version}`,
        exp,
      }),
    ).toString("base64url"),
    `e2e-media-sig-v${version}`,
  ].join(".");
}

const revokedTokens = new Set();
const validMediaTickets = new Set();
const state = {
  logoutCount: 0,
  mediaTicketCount: 0,
  refreshCount: 0,
  quotaRefreshCount: 0,
  observedQueryMainJwt: [],
  issuedMediaTickets: [],
  requestTimeline: [],
  timelineSeq: 0,
  mediaTicketTtlSec: 900,
  nextMediaTicketTtlSec: 900,
  mediaTicketDelayMs: 0,
};

function recordTimeline(entry) {
  state.timelineSeq += 1;
  state.requestTimeline.push({
    seq: state.timelineSeq,
    ts: Date.now(),
    ...entry,
  });
}

const E2E_USER = {
  id: "user-e2e-1",
  email: "e2e@memento.test",
  name: "E2E Tester",
  role: "owner",
  status: "active",
  collector_token: "e2e-collector-token",
  avatar_url: null,
};

function buildLongTurns(count = 120) {
  const turns = [];
  const baseTs = Date.UTC(2026, 11, 19, 10, 0, 0);
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    turns.push({
      role: isUser ? "user" : "assistant",
      content: isUser
        ? `长对话虚拟化测试提问 #${i + 1}：检查滚动窗口渲染稳定性。`
        : `长对话虚拟化测试回复 #${i + 1}：\n\n第 ${i + 1} 条内容用于验证双向虚拟滚动高度估算、上下滚动无白屏且 DOM 节点有界。`,
      created_at: new Date(baseTs + i * 15_000).toISOString(),
    });
  }
  return turns;
}

const LONG_CONV_ID = "conv-e2e-long-120";
const LONG_CONV_TURNS = buildLongTurns(120);
const WORKBENCH_CONV_ID = "conv-e2e-workbench-media";
const WORKBENCH_CONV_TURNS = [
  {
    role: "user",
    content: "请整理本次演进的架构预览图、演示视频与发布校验包，并在右侧工作台展示。",
    created_at: "2026-12-19T14:00:00.000Z",
  },
  {
    role: "assistant",
    content: [
      "已生成设备端产物，可在对话与工作台中安全预览或下载：",
      "",
      "[演示视频](/Users/e2e/memento-artifacts/demo-clip.mp4)",
      "",
      "![系统架构拓扑图](/Users/e2e/memento-artifacts/architecture-preview.png)",
      "",
      "离线归档包：[release-bundle.zip](/Users/e2e/memento-artifacts/release-bundle.zip)",
    ].join("\n"),
    toolCalls: [
      {
        id: "tc-wb-1",
        name: "write_artifact",
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        args: { path: "/Users/e2e/memento-artifacts/architecture-preview.png" },
        result: {
          device_id: "dev-mac-1",
          device_name: "Mac-Studio-M3",
          path: "/Users/e2e/memento-artifacts/architecture-preview.png",
        },
      },
      {
        id: "tc-wb-2",
        name: "write_artifact",
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        args: { path: "/Users/e2e/memento-artifacts/demo-clip.mp4" },
        result: {
          device_id: "dev-mac-1",
          device_name: "Mac-Studio-M3",
          path: "/Users/e2e/memento-artifacts/demo-clip.mp4",
        },
      },
      {
        id: "tc-wb-3",
        name: "write_artifact",
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        args: { path: "/Users/e2e/memento-artifacts/release-bundle.zip" },
        result: {
          device_id: "dev-mac-1",
          device_name: "Mac-Studio-M3",
          path: "/Users/e2e/memento-artifacts/release-bundle.zip",
        },
      },
    ],
    created_at: "2026-12-19T14:00:08.000Z",
  },
];

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function makeSolidPngDataUrl(width, height, r, g, b) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const MULTI_IMAGE_PNG_1 = makeSolidPngDataUrl(390, 844, 0xf2, 0xf2, 0xf7);
const MULTI_IMAGE_PNG_2 = makeSolidPngDataUrl(390, 844, 0xe5, 0xe5, 0xea);
const MULTI_IMAGE_CONV_ID = "conv-e2e-multi-image";
const MULTI_IMAGE_CONV_TURNS = [
  {
    role: "user",
    content: "检查多图放大在触控手机屏上是否严格居中",
    images: [MULTI_IMAGE_PNG_1, MULTI_IMAGE_PNG_2],
    created_at: "2026-12-19T14:10:00.000Z",
  },
  {
    role: "assistant",
    content: "点击任意一张附件图片即可打开全屏灯箱并左右切换。",
    created_at: "2026-12-19T14:10:03.000Z",
  },
];

const conversations = new Map([
  [
    LONG_CONV_ID,
    {
      id: LONG_CONV_ID,
      title: "长对话双向虚拟化验收（120轮）",
      turns: LONG_CONV_TURNS,
      config: { mode: "ask" },
      created_at: "2026-12-19T10:00:00.000Z",
      updated_at: "2026-12-19T10:30:00.000Z",
    },
  ],
  [
    WORKBENCH_CONV_ID,
    {
      id: WORKBENCH_CONV_ID,
      title: "工作台中继媒体产物预览验收",
      turns: WORKBENCH_CONV_TURNS,
      device_id: "dev-mac-1",
      cwd: "/Users/e2e/memento-artifacts",
      config: { execution_mode: "claude", device_id: "dev-mac-1" },
      created_at: "2026-12-19T14:00:00.000Z",
      updated_at: "2026-12-19T14:00:08.000Z",
    },
  ],
  [
    MULTI_IMAGE_CONV_ID,
    {
      id: MULTI_IMAGE_CONV_ID,
      title: "多图灯箱触屏居中验收",
      turns: MULTI_IMAGE_CONV_TURNS,
      config: { mode: "ask" },
      created_at: "2026-12-19T14:10:00.000Z",
      updated_at: "2026-12-19T14:10:03.000Z",
    },
  ],
]);

const E2E_DEVICES = [
  {
    id: "dev-mac-1",
    device_id: "dev-mac-1",
    name: "Mac-Studio-M3",
    collector_version: "1.0.223",
    last_heartbeat: "2026-12-19T15:59:50.000Z",
    online: true,
    document_count: 128,
  },
  {
    id: "dev-linux-2",
    device_id: "dev-linux-2",
    name: "Linux-Worker-01",
    collector_version: "1.0.223",
    last_heartbeat: "2026-12-19T15:59:45.000Z",
    online: true,
    document_count: 64,
  },
];

const E2E_PLUGINS = {
  plugins: [
    {
      id: "studio",
      name: "AI 演播台",
      version: "1.0.0",
      category: "media",
      icon: "film",
      entry_route: "/studio",
      summary: "AI 短剧分镜、母带合成与多平台分发",
      highlights: ["短时票据鉴权", "一键多平台打包"],
      fields: [],
      installed: true,
      enabled: true,
      configured: true,
      ready: true,
      config: {},
    },
  ],
  server_capabilities: { studio: true },
};

const E2E_STUDIO_PROJECT = {
  id: "proj-e2e-1",
  name: "午夜回响",
  slug: "midnight-echo",
  style: "cinematic suspense drama",
  aspect: "vertical",
  default_engine: "external",
  bgm_path: "",
  preset: "chinese_viral_skit",
};

const E2E_STUDIO_EPISODE = {
  id: "ep-e2e-1",
  project_id: "proj-e2e-1",
  title: "第 1 集：雨夜来电",
  slug: "ep-1",
  aspect: "vertical",
  engine: "external",
  transition: "fade",
  transition_duration: 0.4,
  subtitle_preset: "drama",
  title_banner: "午夜回响 | 第一集",
  end_card: "未完待续",
  duck_bgm: true,
  bgm_volume: 0.25,
  bgm_path: "",
  story_text: "午夜十二点，雨声敲窗，林晚接到一通来自十年前的神秘来电。",
  story_confirmed: true,
  story_confirmed_at: 1734600000,
  last_task_id: "task-render-v1",
  shot_count: 2,
  ready_count: 2,
  total_duration: 10,
};

const E2E_STUDIO_COMPUTE = {
  status: "ready",
  stage: "ready",
  provider: "colab",
  gpu: "NVIDIA L40S",
  vram_total_gb: 48,
  vram_free_gb: 36.4,
  comfy_url: "http://127.0.0.1:8188",
  uptime_sec: 420,
  est_cu_used: 0.6,
  hourly_cu_rate: 1.5,
  busy: false,
  auto_shutdown_min: 30,
  auto_shutdown_in_sec: 900,
  error: "",
};

const E2E_STUDIO_SHOTS = [
  {
    id: "shot-e2e-1",
    episode_id: "ep-e2e-1",
    sort_order: 1,
    shot_type: "image",
    duration: 5,
    motion: "zoom_in",
    cast: ["林晚"],
    dialogue: "林晚: 谁在电话那头？",
    subtitle: "谁在电话那头？",
    prompt: "rainy window interior cinematic still",
    active_candidate_id: "cand-img-1",
    candidates: [
      {
        id: "cand-img-1",
        path: "shots/ep-e2e-1/shot1-cover.png",
        kind: "image",
        source: "flux",
        created_at: 1734600000,
      },
    ],
    active_candidate: {
      id: "cand-img-1",
      path: "shots/ep-e2e-1/shot1-cover.png",
      kind: "image",
      source: "flux",
      created_at: 1734600000,
    },
    tts_preview_path: "",
  },
  {
    id: "shot-e2e-2",
    episode_id: "ep-e2e-1",
    sort_order: 2,
    shot_type: "clip",
    duration: 5,
    motion: "zoom_in_handheld",
    cast: ["林晚"],
    dialogue: "林晚: 这个声音不该再出现。",
    subtitle: "这个声音不该再出现。",
    prompt: "phone screen glowing in dark room",
    active_candidate_id: "cand-clip-2",
    candidates: [
      {
        id: "cand-clip-2",
        path: "shots/ep-e2e-1/shot2-clip.mp4",
        kind: "clip",
        source: "i2v",
        created_at: 1734600010,
      },
    ],
    active_candidate: {
      id: "cand-clip-2",
      path: "shots/ep-e2e-1/shot2-clip.mp4",
      kind: "clip",
      source: "i2v",
      created_at: 1734600010,
    },
    tts_preview_path: "",
  },
];

const E2E_STUDIO_PUBLISH_PLATFORMS = {
  platforms: [
    {
      id: "douyin",
      name: "抖音",
      adapter: "playwright",
      login_url: "https://creator.douyin.com",
      upload_url: "https://creator.douyin.com/upload",
      max_title: 30,
      max_desc: 500,
      max_tags: 5,
      supports_draft: true,
      supports_schedule: true,
      style_hint: "强钩子短标题",
      agent_status: {
        platform: "douyin",
        adapter: "playwright",
        logged_in: true,
        ready: true,
        detail: "ok",
      },
    },
  ],
  agent: {
    online: true,
    mode: "pull",
    last_seen: 1734600000,
    url: "",
    playwright: true,
    biliup: false,
    chrome: true,
    error: "",
    platform_status: {
      douyin: {
        platform: "douyin",
        adapter: "playwright",
        logged_in: true,
        ready: true,
        detail: "ok",
      },
    },
  },
};

const E2E_STUDIO_PUBLISH_OVERVIEW = {
  episode: E2E_STUDIO_EPISODE,
  video: {
    name: "ep1-master.mp4",
    path: "renders/ep-e2e-1/ep1-master.mp4",
    size_bytes: 12582912,
    url: "/api/studio/episodes/ep-e2e-1/latest-video",
  },
  covers: [
    {
      name: "cover-1.png",
      path: "publish/ep-e2e-1/cover-1.png",
      url: "/api/studio/assets?path=publish/ep-e2e-1/cover-1.png",
    },
    {
      name: "cover-2.png",
      path: "publish/ep-e2e-1/cover-2.png",
      url: "/api/studio/assets?path=publish/ep-e2e-1/cover-2.png",
    },
  ],
  jobs: [
    {
      id: "pjob-e2e-1",
      project_id: "proj-e2e-1",
      episode_id: "ep-e2e-1",
      platform: "douyin",
      status: "prepared",
      mode: "draft",
      title: "雨夜来电高能反转｜悬疑短剧第1集",
      description: "午夜来电悬疑短剧成片分发测试",
      tags: ["悬疑短剧", "反转"],
      cover_path: "publish/ep-e2e-1/cover-1.png",
      video_path: "publish/ep-e2e-1/douyin.mp4",
      video_sha256: "e2e-sha256-douyin-ep1",
      scheduled_at: "",
      agent_job_id: "",
      published_url: "",
      error: "",
      logs: [],
      created_at: 1734600000,
      updated_at: 1734600000,
    },
  ],
  has_zip: true,
  zip_url: "/api/studio/episodes/ep-e2e-1/publish/bundle.zip",
};

const E2E_PLANS = [
  {
    id: "plan-e2e-collab-1",
    title: "跨设备并发改造：媒体票据续签与 E2E 验收",
    goal: "按模块拆分给多台在线设备并发执行：Mac Studio 负责服务端签发加固，Linux 执行机负责 Web 端续签与端到端回归。",
    status: "running",
    auto_start: true,
    cwd: "/Users/haixingdong/dev/memento",
    source_device_id: "dev-mac-1",
    project_id: null,
    options: {
      excluded_models: [
        {
          agent: "codex",
          model: "gpt-5.3-codex",
          reason: "5小时窗口额度用完",
          devices: ["Linux-Worker-01"],
        },
      ],
    },
    plan_note: "按设备可用额度提前锁定执行节点与具体模型，自动剔除额度耗尽模型。",
    summary: null,
    error: null,
    step_counts: { succeeded: 1, running: 1, pending: 1 },
    step_total: 3,
    created_at: "2026-12-19T13:00:00.000Z",
    updated_at: "2026-12-19T13:12:00.000Z",
    started_at: "2026-12-19T13:01:00.000Z",
    finished_at: null,
    roster: [
      {
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        agent: "claude",
        model: "claude-opus-4-6",
        steps: ["step-1", "step-3"],
      },
      {
        device_id: "dev-linux-2",
        device_name: "Linux-Worker-01",
        agent: "antigravity",
        model: "gemini-3-pro",
        steps: ["step-2"],
      },
    ],
    steps: [
      {
        id: "step-1",
        kind: "work",
        title: "服务端媒体票据签发接口加固",
        prompt: "检查 /api/auth/media-ticket 的受限 scope 与 HttpOnly Cookie 写入逻辑。",
        acceptance: "所有流媒体接口强制校验 scoped ticket 且拒绝主 JWT 查询参数",
        depends_on: [],
        agent: "claude",
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        model: "claude-opus-4-6",
        status: "succeeded",
        attempts: 1,
        history: [],
        task_id: null,
        result: "已完成服务端 media_ticket 签发、吊销与受限 scope 校验，单测全部通过。",
        error: null,
        workspace: { status: "applied", files: 3 },
        started_at: "2026-12-19T13:01:00.000Z",
        finished_at: "2026-12-19T13:06:00.000Z",
      },
      {
        id: "step-2",
        kind: "work",
        title: "Web 端下载链接票据自动续签",
        prompt: "接入 useFreshMediaSource 与 startMediaTicketRenewal，确保轮换后 bundle.zip 自动刷新。",
        acceptance: "票据轮换后页面无需刷新即可拿到最新 ?ticket= 链接",
        depends_on: [],
        agent: "antigravity",
        device_id: "dev-linux-2",
        device_name: "Linux-Worker-01",
        model: "gemini-3-pro",
        status: "running",
        attempts: 1,
        history: [],
        task_id: null,
        result: null,
        error: null,
        workspace: null,
        started_at: "2026-12-19T13:01:30.000Z",
        finished_at: null,
      },
      {
        id: "step-3",
        kind: "review",
        title: "全仓回归与交付复核",
        prompt: "聚合所有改动并运行 Playwright 全套端到端验收。",
        acceptance: "typecheck、单元测试与 9 个 E2E spec 全部通过",
        depends_on: ["step-1", "step-2"],
        agent: "claude",
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        model: "claude-opus-4-6",
        status: "pending",
        attempts: 0,
        history: [],
        task_id: null,
        result: null,
        error: null,
        workspace: null,
        started_at: null,
        finished_at: null,
      },
    ],
  },
  {
    id: "plan-e2e-done-2",
    title: "长期记忆检索与知识图谱索引优化",
    goal: "拆分全文检索表并验证日历查询部分索引命中。",
    status: "succeeded",
    auto_start: true,
    cwd: "/Users/haixingdong/dev/memento",
    source_device_id: "dev-mac-1",
    project_id: null,
    options: {},
    plan_note: "单机低风险迁移，完成后自动跑回归测试。",
    summary: "全部索引优化已完成，查询延迟从 806ms 降至 12ms。",
    error: null,
    step_counts: { succeeded: 2 },
    step_total: 2,
    created_at: "2026-12-18T09:00:00.000Z",
    updated_at: "2026-12-18T09:25:00.000Z",
    started_at: "2026-12-18T09:01:00.000Z",
    finished_at: "2026-12-18T09:25:00.000Z",
    roster: [
      {
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        agent: "claude",
        model: "claude-opus-4-6",
        steps: ["done-step-1", "done-step-2"],
      },
    ],
    steps: [
      {
        id: "done-step-1",
        kind: "work",
        title: "建立部分索引与迁移脚本",
        prompt: "使用 CONCURRENTLY 建立真实消息部分索引。",
        acceptance: "EXPLAIN 走 Index Scan",
        depends_on: [],
        agent: "claude",
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        model: "claude-opus-4-6",
        status: "succeeded",
        attempts: 1,
        history: [],
        task_id: null,
        result: "索引建立完成并验证命中。",
        error: null,
        workspace: { status: "applied", files: 2 },
        started_at: "2026-12-18T09:01:00.000Z",
        finished_at: "2026-12-18T09:15:00.000Z",
      },
      {
        id: "done-step-2",
        kind: "review",
        title: "压测与数据一致性复核",
        prompt: "复核慢查询与行数一致性。",
        acceptance: "零回归",
        depends_on: ["done-step-1"],
        agent: "claude",
        device_id: "dev-mac-1",
        device_name: "Mac-Studio-M3",
        model: "claude-opus-4-6",
        status: "succeeded",
        attempts: 1,
        history: [],
        task_id: null,
        result: "全部复核通过。",
        error: null,
        workspace: { status: "unchanged", files: 0 },
        started_at: "2026-12-18T09:16:00.000Z",
        finished_at: "2026-12-18T09:25:00.000Z",
      },
    ],
  },
];

const E2E_MEMORY_TREE = [
  {
    id: "folder-rules",
    name: "工程铁律",
    title: "工程铁律",
    category: "rules",
    tree_path: "/rules",
    is_folder: true,
    children: [
      {
        id: "mem-rule-jwt",
        name: "禁止主 JWT 进入 URL 查询参数",
        title: "禁止主 JWT 进入 URL 查询参数",
        category: "rules",
        tree_path: "/rules/media-ticket-guard",
        is_folder: false,
        key: "media-ticket-guard",
        content: "所有图片、视频与打包下载统一通过短时受限 media_ticket 鉴权，严禁把主令牌 dr_token 拼入 URL。",
      },
      {
        id: "mem-rule-verify",
        name: "改动必须真实测试验收后汇报",
        title: "改动必须真实测试验收后汇报",
        category: "rules",
        tree_path: "/rules/real-verification",
        is_folder: false,
        key: "real-verification",
        content: "代码改动后须运行真实类型检查与 Playwright 端到端用例，确认全绿后再交付。",
      },
    ],
  },
  {
    id: "folder-arch",
    name: "架构决策",
    title: "架构决策",
    category: "architecture",
    tree_path: "/architecture",
    is_folder: true,
    children: [
      {
        id: "mem-arch-monorepo",
        name: "Memento 全 TypeScript Monorepo",
        title: "Memento 全 TypeScript Monorepo",
        category: "architecture",
        tree_path: "/architecture/ts-monorepo",
        is_folder: false,
        key: "ts-monorepo",
        content: "Web 与桌面端采用 Electron + React + Next.js，后端服务与采集器统一 TypeScript 架构。",
      },
    ],
  },
  {
    id: "folder-pref",
    name: "偏好习惯",
    title: "偏好习惯",
    category: "preference",
    tree_path: "/preference",
    is_folder: true,
    children: [
      {
        id: "mem-pref-mobile",
        name: "全功能移动端零横向溢出适配",
        title: "全功能移动端零横向溢出适配",
        category: "preference",
        tree_path: "/preference/mobile-fit",
        is_folder: false,
        key: "mobile-fit",
        content: "所有页面须在 320px 和 390px 移动端视口下完整排版，内容不得跑出屏幕。",
      },
    ],
  },
];

const E2E_MEMORY_GRAPH = {
  nodes: [
    { id: "ent-memento", name: "Memento", type: "project", summary: "跨设备 AI 共享记忆与远程调度工作台。" },
    { id: "ent-ticket", name: "MediaTicket", type: "concept", summary: "短时受限媒体票据机制，自动续签并隔离主 JWT。" },
    { id: "ent-playwright", name: "Playwright", type: "tool", summary: "真浏览器端到端回归测试框架。" },
  ],
  edges: [
    { source: "ent-memento", target: "ent-ticket", type: "enforces", strength: 0.95 },
    { source: "ent-memento", target: "ent-playwright", type: "verified_by", strength: 0.9 },
  ],
};

function buildAgentQuotas(deviceId, refreshed = false) {
  const nowIso = new Date().toISOString();
  const targetDevice =
    E2E_DEVICES.find((d) => d.device_id === deviceId || d.id === deviceId || d.name === deviceId) || E2E_DEVICES[0];
  return {
    device_id: targetDevice.device_id,
    device_name: targetDevice.name,
    timestamp: nowIso,
    updated_at: nowIso,
    device_online: true,
    is_fallback: false,
    stale: false,
    refreshed,
    tools: {
      antigravity: {
        tool: "antigravity",
        name: "Google Antigravity",
        available: true,
        logged_in: true,
        account_email: "dev@memento.test",
        plan_name: "Google AI Pro",
        quota_type: "percentage",
        probe_source: "agy-cli",
        remaining_percent: 82,
        default_model: "gemini-3-pro",
        reset_time: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
        models: [
          { label: "Gemini 3 Pro", model_id: "gemini-3-pro", remaining_percent: 82, status_text: "82%" },
          { label: "Gemini 3 Flash", model_id: "gemini-3-flash", remaining_percent: 94, status_text: "94%" },
        ],
      },
      claude_code: {
        tool: "claude_code",
        name: "Claude Code",
        available: true,
        logged_in: true,
        account_email: "claude@memento.test",
        plan_name: "Claude Max",
        tier: "MAX",
        quota_type: "percentage",
        probe_source: "oauth",
        remaining_percent: 76,
        details: {
          five_hour_utilization: 24,
          seven_day_utilization: 18,
          five_hour_resets_at: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
          seven_day_resets_at: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
        },
        models: [
          { label: "Claude Opus 4.6", model_id: "claude-opus-4-6", status_text: "可用" },
          { label: "Claude Sonnet 4.6", model_id: "claude-sonnet-4-6", status_text: "可用" },
        ],
      },
      codex: {
        tool: "codex",
        name: "OpenAI Codex",
        available: true,
        logged_in: true,
        account_email: "codex@memento.test",
        plan_name: "ChatGPT Plus",
        tier: "PLUS",
        quota_type: "dynamic_rate_limit",
        probe_source: "cli",
        models: [{ label: "GPT-5.3 Codex", model_id: "gpt-5.3-codex", status_text: "Plus 动态保障" }],
      },
      workbuddy: {
        tool: "workbuddy",
        name: "WorkBuddy",
        available: true,
        logged_in: true,
        account_name: "Memento Dev",
        plan_name: "WorkBuddy 个人版",
        tier: "CN",
        probe_source: "acp-gateway",
        details: { gateway_online: true, gateway_alive: true },
        models: [{ label: "DeepSeek V3", model_id: "deepseek-v3", status_text: "免费额度可用" }],
      },
    },
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function getBearer(req) {
  const auth = req.headers.authorization || "";
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

function isAuthorized(req) {
  const tok = getBearer(req);
  if (!tok) return false;
  if (revokedTokens.has(tok)) return false;
  return tok === MAIN_JWT || tok.startsWith("e2e-main-jwt-refreshed-");
}

function ensureStandaloneAssets() {
  const standaloneDir = join(webRoot, ".next", "standalone", "apps", "web");
  const serverJs = join(standaloneDir, "server.js");
  if (!existsSync(serverJs)) {
    throw new Error(`Next.js standalone build not found at ${serverJs}. Run 'npm run build -w web' first.`);
  }
  const srcStatic = join(webRoot, ".next", "static");
  const dstStatic = join(standaloneDir, ".next", "static");
  if (existsSync(srcStatic) && !existsSync(dstStatic)) {
    mkdirSync(dirname(dstStatic), { recursive: true });
    cpSync(srcStatic, dstStatic, { recursive: true });
  }
  const srcPublic = join(webRoot, "public");
  const dstPublic = join(standaloneDir, "public");
  if (existsSync(srcPublic) && !existsSync(dstPublic)) {
    cpSync(srcPublic, dstPublic, { recursive: true });
  }
  return serverJs;
}

async function waitForUrl(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url);
      if (resp.status < 500) return;
    } catch {
      // retry until Next.js finishes booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function parseCookies(req) {
  const raw = req.headers.cookie || "";
  const out = {};
  if (typeof raw !== "string" || !raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function sendBinaryWithRange(req, res, bytes, contentType, extraHeaders = {}) {
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
      if (start >= 0 && end >= start && start < bytes.length) {
        const slice = bytes.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": contentType,
          "Content-Length": String(slice.length),
          "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          ...extraHeaders,
        });
        res.end(slice);
        return;
      }
    }
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(bytes.length),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(bytes);
}

function isMainJwtString(val) {
  return Boolean(val && (val === MAIN_JWT || val.startsWith("e2e-main-jwt-")));
}

function handleProtectedMediaStream(req, res, url, kind, bytes, contentType, extraHeaders = {}) {
  const qTicket = url.searchParams.get("ticket") || "";
  const cookies = parseCookies(req);
  const cTicket = cookies.memento_media_ticket || "";
  const hasMainJwt =
    isMainJwtString(qTicket) ||
    isMainJwtString(url.searchParams.get("token") || "") ||
    isMainJwtString(url.searchParams.get("access_token") || "");

  recordTimeline({
    kind,
    method: (req.method || "GET").toUpperCase(),
    path: url.pathname,
    fullPath: `${url.pathname}${url.search}`,
    hasTicket: Boolean(qTicket),
    ticket: qTicket || null,
    hasCookieTicket: Boolean(cTicket),
    hasMainJwt,
  });

  if (hasMainJwt) {
    return sendJson(res, 403, { detail: "Main JWT is forbidden in media URL query parameters" });
  }
  const authorizedByTicket = Boolean(
    (qTicket && validMediaTickets.has(qTicket)) || (cTicket && validMediaTickets.has(cTicket)),
  );
  if (!authorizedByTicket && !isAuthorized(req)) {
    return sendJson(res, 401, { detail: "Valid scoped media ticket required" });
  }
  sendBinaryWithRange(req, res, bytes, contentType, extraHeaders);
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = (req.method || "GET").toUpperCase();

  // Track if any client accidentally leaks the long-lived main JWT in query string
  const qToken =
    url.searchParams.get("token") ||
    url.searchParams.get("access_token") ||
    url.searchParams.get("ticket") ||
    "";
  if (isMainJwtString(qToken)) {
    state.observedQueryMainJwt.push(`${method} ${pathname}`);
  }

  // Test control endpoint for resetting state between specs
  if (pathname === "/api/__e2e/state") {
    if (method === "POST") {
      const raw = await readBody(req);
      let cfg = {};
      if (raw) {
        try {
          cfg = JSON.parse(raw);
        } catch {
          cfg = {};
        }
      }
      revokedTokens.clear();
      validMediaTickets.clear();
      state.logoutCount = 0;
      state.mediaTicketCount = 0;
      state.refreshCount = 0;
      state.quotaRefreshCount = 0;
      state.observedQueryMainJwt = [];
      state.issuedMediaTickets = [];
      state.requestTimeline = [];
      state.timelineSeq = 0;
      state.mediaTicketTtlSec = Number(cfg.mediaTicketTtlSec) > 0 ? Number(cfg.mediaTicketTtlSec) : 900;
      state.nextMediaTicketTtlSec = Number(cfg.nextMediaTicketTtlSec) > 0 ? Number(cfg.nextMediaTicketTtlSec) : 900;
      state.mediaTicketDelayMs = Number(cfg.mediaTicketDelayMs) > 0 ? Number(cfg.mediaTicketDelayMs) : 0;
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 200, {
      ...state,
      revokedCount: revokedTokens.size,
    });
  }

  if (pathname === "/health") {
    return sendJson(res, 200, { status: "ok", version: "e2e-local" });
  }
  if (pathname === "/health/ready") {
    return sendJson(res, 200, { status: "ok", version: "e2e-local", cluster: "ok", redis: "ok", db: "ok" });
  }
  if (pathname === "/api/system/update/check") {
    return sendJson(res, 200, { has_update: false, latest_version: "1.0.219" });
  }
  if (pathname === "/api/auth/options") {
    return sendJson(res, 200, {
      has_any_user: true,
      password_login: true,
      github_enabled: false,
      wechat_enabled: false,
      sso_enabled: false,
      registration_mode: "open",
    });
  }
  if (pathname === "/api/auth/login" && method === "POST") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    if (body.email === "e2e@memento.test" && body.password === "e2e-secret-pass") {
      revokedTokens.delete(MAIN_JWT);
      return sendJson(res, 200, {
        access_token: MAIN_JWT,
        refresh_token: REFRESH_JWT,
        token_type: "bearer",
        user_id: E2E_USER.id,
        role: E2E_USER.role,
      });
    }
    return sendJson(res, 401, { detail: "Invalid credentials" });
  }
  if (pathname === "/api/auth/logout" && method === "POST") {
    const tok = getBearer(req);
    if (tok) revokedTokens.add(tok);
    state.logoutCount += 1;
    return sendJson(
      res,
      200,
      { ok: true, revoked: true },
      { "Set-Cookie": "memento_media_ticket=; HttpOnly; SameSite=Lax; Path=/api/; Max-Age=0" },
    );
  }
  if (pathname === "/api/auth/refresh" && method === "POST") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    if (isAuthorized(req) || (body.refresh_token === REFRESH_JWT && !revokedTokens.has(MAIN_JWT))) {
      state.refreshCount += 1;
      return sendJson(res, 200, {
        access_token: MAIN_JWT,
        refresh_token: REFRESH_JWT,
        token_type: "bearer",
        user_id: E2E_USER.id,
        role: E2E_USER.role,
      });
    }
    return sendJson(res, 401, { detail: "Token has been revoked" });
  }
  if (pathname === "/api/auth/media-ticket" && method === "POST") {
    if (!isAuthorized(req)) return sendJson(res, 401, { detail: "Unauthorized" });
    if (state.mediaTicketDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.mediaTicketDelayMs));
    }
    state.mediaTicketCount += 1;
    const ttlSec = state.mediaTicketCount === 1 ? state.mediaTicketTtlSec : state.nextMediaTicketTtlSec;
    const ticket = mintScopedMediaTicket(state.mediaTicketCount, ttlSec);
    validMediaTickets.add(ticket);
    state.issuedMediaTickets.push(ticket);
    recordTimeline({
      kind: "media_ticket",
      method: "POST",
      path: pathname,
      fullPath: pathname,
      hasTicket: true,
      ticket,
      ttlSec,
    });
    return sendJson(
      res,
      200,
      {
        ticket,
        scope: "media_ticket",
        expires_in: ttlSec,
        expires_at: Math.floor(Date.now() / 1000) + ttlSec,
      },
      { "Set-Cookie": `memento_media_ticket=${ticket}; HttpOnly; SameSite=Lax; Path=/api/; Max-Age=${ttlSec}` },
    );
  }
  if (pathname === "/api/auth/me") {
    if (!isAuthorized(req)) return sendJson(res, 401, { detail: "Unauthorized" });
    return sendJson(res, 200, E2E_USER);
  }

  // Scoped media-ticket protected streaming & download routes (native <img>/<video>/<a> omit Authorization)
  if (pathname === "/api/studio/assets" && method === "GET") {
    const relPath = (url.searchParams.get("path") || "").toLowerCase();
    const isVideo = relPath.endsWith(".mp4") || relPath.endsWith(".webm");
    return handleProtectedMediaStream(
      req,
      res,
      url,
      "studio_asset",
      isVideo ? TINY_MP4_BYTES : TINY_PNG_BYTES,
      isVideo ? "video/mp4" : "image/png",
    );
  }
  if (/^\/api\/studio\/episodes\/[^/]+\/latest-video$/.test(pathname) && method === "GET") {
    return handleProtectedMediaStream(req, res, url, "studio_video", TINY_MP4_BYTES, "video/mp4");
  }
  if (/^\/api\/studio\/episodes\/[^/]+\/publish\/bundle\.zip$/.test(pathname) && method === "GET") {
    return handleProtectedMediaStream(req, res, url, "studio_bundle", TINY_ZIP_BYTES, "application/zip", {
      "Content-Disposition": 'attachment; filename="bundle.zip"',
    });
  }
  const relayMatch = pathname.match(/^\/api\/devices\/([^/]+)\/files\/stream(?:\/([^/]+))?$/);
  if (relayMatch && method === "GET") {
    const fileName = decodeURIComponent(relayMatch[2] || url.searchParams.get("path") || "file").toLowerCase();
    const isVideo = fileName.endsWith(".mp4") || fileName.endsWith(".webm");
    const isZip = fileName.endsWith(".zip");
    const bytes = isVideo ? TINY_MP4_BYTES : isZip ? TINY_ZIP_BYTES : TINY_PNG_BYTES;
    const contentType = isVideo ? "video/mp4" : isZip ? "application/zip" : "image/png";
    return handleProtectedMediaStream(req, res, url, "device_relay", bytes, contentType);
  }

  // Public share endpoints with XSS payloads + safe Markdown & Mermaid
  if (pathname === "/api/share/public/xss-demo") {
    return sendJson(res, 200, {
      kind: "conversation",
      target_id: "conv-xss-demo",
      title: "公开分享 XSS 防护实测",
      owner_name: "E2E Tester",
      expires_at: null,
      created_at: "2026-12-19T12:00:00.000Z",
      view_count: 7,
      directed: false,
    });
  }
  if (pathname === "/api/share/public/xss-demo/data") {
    return sendJson(res, 200, {
      kind: "conversation",
      data: {
        total_conversations: 1,
        conversations: [
          {
            id: "conv-xss-demo",
            title: "安全分享回归验证",
            type: "ask",
            tool_id: "ask",
            created_at: "2026-12-19T12:00:00.000Z",
            message_count: 2,
            turns: [
              {
                role: "user",
                content: "请验证公开分享页的 XSS 拦截能力与正常 Markdown 渲染。",
                created_at: "2026-12-19T12:00:00.000Z",
              },
              {
                role: "assistant",
                content: [
                  "## 安全渲染验收报告",
                  "",
                  "合法正文段落与行内公式 $E = mc^2$ 应正常展示。",
                  "",
                  "<script>window.__xssTriggered = 'script';</script>",
                  "<img src=\"x\" onerror=\"window.__xssTriggered = 'img-onerror'\" />",
                  "<iframe src=\"javascript:window.__xssTriggered='iframe'\"></iframe>",
                  "<svg onload=\"window.__xssTriggered = 'svg-onload'\"></svg>",
                  "[危险链接](javascript:window.__xssTriggered='js-link')",
                  "",
                  "```ts",
                  "export const safeCheck = 'rendered-ok';",
                  "```",
                  "",
                  "```mermaid",
                  "flowchart LR",
                  "  A[用户输入] --> B[rehype-sanitize]",
                  "  B --> C[安全 DOM]",
                  "```",
                ].join("\n"),
                created_at: "2026-12-19T12:00:05.000Z",
              },
            ],
          },
        ],
      },
    });
  }

  // SSE live events stream
  if (pathname === "/api/events/stream") {
    if (!isAuthorized(req)) return sendJson(res, 401, { detail: "Unauthorized" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": keepalive\n\n");
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n");
    }, 15_000);
    req.on("close", () => clearInterval(timer));
    return;
  }

  // Authenticated app bootstrap APIs
  if (!isAuthorized(req)) {
    return sendJson(res, 401, { detail: "Unauthorized" });
  }

  if (pathname === "/api/ask/conversations" && method === "GET") {
    const items = Array.from(conversations.values()).map((c) => ({
      id: c.id,
      title: c.title,
      turn_count: c.turns.length,
      message_count: c.turns.length,
      device_id: c.device_id ?? null,
      cwd: c.cwd ?? null,
      config: c.config,
      created_at: c.created_at,
      updated_at: c.updated_at,
    }));
    return sendJson(res, 200, { items, total: items.length, conversations: items });
  }
  if (pathname === "/api/ask/active-runs" || pathname === "/api/ask/runs/active") {
    return sendJson(res, 200, { runs: [] });
  }
  const convMatch = pathname.match(/^\/api\/ask\/conversations\/([^/]+)$/);
  if (convMatch && method === "GET") {
    const cid = decodeURIComponent(convMatch[1]);
    const conv = conversations.get(cid);
    if (!conv) return sendJson(res, 404, { detail: "Not Found" });
    return sendJson(res, 200, {
      ...conv,
      total_turns: conv.turns.length,
      has_more: false,
      active_run: null,
    });
  }
  if (pathname === "/api/ask" && method === "POST") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const cid = body.conversation_id || "conv-e2e-stream-1";
    const question = String(body.question || "");
    const answerText = `已完成 E2E 流式回复：收到「${question}」，并验证了思考过程、工具调用与正文增量渲染。`;
    const existing = conversations.get(cid) || {
      id: cid,
      title: question.slice(0, 28) || "新对话",
      turns: [],
      config: { mode: "ask" },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    existing.turns.push(
      { role: "user", content: question, created_at: new Date().toISOString() },
      {
        role: "assistant",
        content: answerText,
        thinking: "正在分析 E2E 请求并组织结构化回复...",
        toolCalls: [{ id: "tc-e2e-1", name: "memory_search", args: { query: question }, result: { count: 2 } }],
        created_at: new Date().toISOString(),
      },
    );
    existing.updated_at = new Date().toISOString();
    conversations.set(cid, existing);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const frames = [
      { id: 1, data: { type: "run_started", run_id: "run-e2e-1", conversation_id: cid } },
      { id: 2, data: { type: "conversation_id", id: cid } },
      { id: 3, data: { type: "thinking", text: "正在分析 E2E 请求并组织结构化回复..." } },
      { id: 4, data: { type: "tool_call", id: "tc-e2e-1", name: "memory_search", args: { query: question } } },
      { id: 5, data: { type: "tool_result", id: "tc-e2e-1", name: "memory_search", result: { count: 2 } } },
      { id: 6, data: { type: "delta", text: "已完成 E2E 流式回复：" } },
      { id: 7, data: { type: "delta", text: `收到「${question}」，并验证了思考过程、工具调用与正文增量渲染。` } },
      { id: 8, data: { type: "done", conversation_id: cid } },
    ];
    for (const f of frames) {
      res.write(`id: ${f.id}\ndata: ${JSON.stringify(f.data)}\n\n`);
      await new Promise((r) => setTimeout(r, 25));
    }
    res.end();
    return;
  }

  // Plugins & Studio mock endpoints
  if (pathname === "/api/plugins" && method === "GET") {
    return sendJson(res, 200, E2E_PLUGINS);
  }
  if (pathname === "/api/studio/health" && method === "GET") {
    return sendJson(res, 200, {
      online: true,
      filmkit_url: "http://127.0.0.1:8787",
      compute: E2E_STUDIO_COMPUTE,
      error: "",
    });
  }
  if (pathname === "/api/studio/presets" && method === "GET") {
    return sendJson(res, 200, {
      presets: {
        chinese_viral_skit: {
          label: "中式悬疑短剧",
          style: "cinematic suspense drama",
          subtitle_preset: "drama",
        },
      },
    });
  }
  if (pathname === "/api/studio/projects" && method === "GET") {
    return sendJson(res, 200, { projects: [E2E_STUDIO_PROJECT] });
  }
  if (/^\/api\/studio\/projects\/[^/]+$/.test(pathname) && method === "GET") {
    return sendJson(res, 200, {
      project: E2E_STUDIO_PROJECT,
      characters: [
        {
          id: "char-1",
          project_id: E2E_STUDIO_PROJECT.id,
          name: "林晚",
          role: "主角",
          look: "黑色风衣",
          voice: "zh-CN-XiaoxiaoNeural",
          rate: "+0%",
          pitch: "+0Hz",
          reference_path: "",
        },
      ],
      episodes: [E2E_STUDIO_EPISODE],
    });
  }
  if (/^\/api\/studio\/episodes\/[^/]+\/stream-status$/.test(pathname) && method === "GET") {
    return sendJson(res, 200, { ready: true, variant: "720p" });
  }
  if (/^\/api\/studio\/episodes\/[^/]+\/publish$/.test(pathname) && method === "GET") {
    return sendJson(res, 200, E2E_STUDIO_PUBLISH_OVERVIEW);
  }
  if (/^\/api\/studio\/episodes\/[^/]+$/.test(pathname) && method === "GET") {
    return sendJson(res, 200, {
      project: E2E_STUDIO_PROJECT,
      episode: E2E_STUDIO_EPISODE,
      characters: [
        {
          id: "char-1",
          project_id: E2E_STUDIO_PROJECT.id,
          name: "林晚",
          role: "主角",
          look: "黑色风衣",
          voice: "zh-CN-XiaoxiaoNeural",
          rate: "+0%",
          pitch: "+0Hz",
          reference_path: "",
        },
      ],
      shots: E2E_STUDIO_SHOTS,
      last_task: {
        id: "task-render-v1",
        status: "succeeded",
        title: "母带合成完成",
        progress: 100,
      },
    });
  }
  if (pathname === "/api/studio/publish/platforms" && method === "GET") {
    return sendJson(res, 200, E2E_STUDIO_PUBLISH_PLATFORMS);
  }
  if (pathname === "/api/studio/voices" && method === "GET") {
    return sendJson(res, 200, {
      voices: [{ id: "zh-CN-XiaoxiaoNeural", label: "晓晓（悬疑旁白）", gender: "female" }],
    });
  }
  if (pathname === "/api/studio/bgm" && method === "GET") {
    return sendJson(res, 200, { items: [] });
  }
  if (pathname === "/api/studio/settings" && method === "GET") {
    return sendJson(res, 200, {
      settings: { publish_default_mode: "draft", publish_dedup_remux: true },
    });
  }
  if (pathname === "/api/studio/compute/account" && method === "GET") {
    return sendJson(res, 200, {
      account: {
        cli_installed: true,
        cli_authorized: true,
        balance_cu: 98.5,
        usage_rate_per_hr: 1.5,
        active_assignments: 1,
        sessions: [],
        checked_at: 1734600000,
        error: "",
      },
      compute: E2E_STUDIO_COMPUTE,
      config: {
        compute_provider: "colab",
        compute_colab_gpus: "L40S",
        compute_colab_high_mem: true,
        compute_colab_session: "default",
        compute_models: "flux",
        compute_auto_shutdown_min: 30,
        compute_dual_worker: false,
        compute_gdrive_cache: true,
        compute_hourly_cu_rate: 1.5,
      },
    });
  }
  if (pathname === "/api/studio/compute/status" && method === "GET") {
    return sendJson(res, 200, { compute: E2E_STUDIO_COMPUTE });
  }

  // Collaborative plans mock endpoints
  if (pathname === "/api/plans" && method === "GET") {
    return sendJson(res, 200, E2E_PLANS);
  }
  const planMatch = pathname.match(/^\/api\/plans\/([^/]+)$/);
  if (planMatch && method === "GET") {
    const pid = decodeURIComponent(planMatch[1]);
    const found = E2E_PLANS.find((p) => p.id === pid);
    if (!found) return sendJson(res, 404, { detail: "Plan not found" });
    return sendJson(res, 200, found);
  }

  // Devices, P2P locate fallback, capabilities & real-time agent quotas
  if (pathname === "/api/devices" && method === "GET") {
    return sendJson(res, 200, E2E_DEVICES);
  }
  if (/^\/api\/devices\/[^/]+\/files\/locate$/.test(pathname) && method === "GET") {
    return sendJson(res, 200, { local: true });
  }
  if (pathname === "/api/ask/capabilities" && method === "GET") {
    const tool = url.searchParams.get("tool") || "claude";
    return sendJson(res, 200, {
      tool,
      models: [
        { id: "claude-opus-4-6", name: "Claude Opus 4.6", is_default: true },
        { id: "gemini-3-pro", name: "Gemini 3 Pro" },
      ],
      default_model: "claude-opus-4-6",
      supports_effort: false,
      default_effort: "",
      effort_options: [],
    });
  }
  if (pathname === "/api/agent/quotas" && method === "GET") {
    return sendJson(res, 200, buildAgentQuotas(url.searchParams.get("device_id") || "", false));
  }
  if (pathname === "/api/agent/quotas/refresh" && method === "POST") {
    state.quotaRefreshCount += 1;
    return sendJson(res, 200, buildAgentQuotas(url.searchParams.get("device_id") || "", true));
  }

  // Long-term memory & knowledge graph mock endpoints
  if (pathname === "/api/memory/core/tree" && method === "GET") {
    const category = (url.searchParams.get("category") || "").trim().toLowerCase();
    const tree = category
      ? E2E_MEMORY_TREE.filter((root) => root.category.toLowerCase() === category)
      : E2E_MEMORY_TREE;
    return sendJson(res, 200, { tree });
  }
  if (pathname === "/api/memory/graph" && method === "GET") {
    const entityType = (url.searchParams.get("entity_type") || "").trim().toLowerCase();
    const nodes = entityType
      ? E2E_MEMORY_GRAPH.nodes.filter((n) => n.type.toLowerCase() === entityType)
      : E2E_MEMORY_GRAPH.nodes;
    const nodeIds = new Set(nodes.map((n) => n.id));
    const edges = E2E_MEMORY_GRAPH.edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target));
    return sendJson(res, 200, { nodes, edges });
  }
  if (pathname === "/api/memory/stats" && method === "GET") {
    return sendJson(res, 200, {
      entities: E2E_MEMORY_GRAPH.nodes.length,
      relations: E2E_MEMORY_GRAPH.edges.length,
      observations: 6,
      embeddings: E2E_MEMORY_GRAPH.nodes.length,
      entity_types: { project: 1, concept: 1, tool: 1 },
      total: 4,
      categories: { rules: 2, architecture: 1, preference: 1 },
    });
  }
  if (pathname === "/api/memory/core/markdown" && method === "GET") {
    return sendJson(res, 200, {
      markdown: [
        "# MEMORY.md",
        "",
        "## 工程铁律",
        "",
        "- 禁止主 JWT 进入 URL 查询参数，统一使用短时受限 media_ticket。",
        "- 改动必须真实测试验收后汇报。",
      ].join("\n"),
    });
  }
  if (pathname === "/api/memory/search" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const catalog = [
      {
        id: "ent-ticket",
        name: "MediaTicket",
        type: "entity",
        entity_type: "concept",
        summary: "短时受限媒体票据机制，负责隔离主 JWT 并支持下载链接自动续签。",
      },
      {
        id: "ent-memento",
        name: "Memento",
        type: "entity",
        entity_type: "project",
        summary: "跨设备 AI 共享记忆与远程调度工作台。",
      },
      {
        id: "ent-playwright",
        name: "Playwright",
        type: "entity",
        entity_type: "tool",
        summary: "真浏览器端到端回归测试框架。",
      },
    ];
    const matched = q
      ? catalog.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.summary.toLowerCase().includes(q) ||
            item.entity_type.toLowerCase().includes(q),
        )
      : catalog;
    return sendJson(res, 200, matched);
  }
  if (pathname === "/api/memory/semantic" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const passages = [
      {
        id: "doc-e2e-1",
        title: "媒体票据续签与工作台安全设计",
        snippet: "冷启动先签发短时 media_ticket，所有图片/视频/bundle.zip 统一使用受限 ?ticket= 并随轮换自动更新。",
        tool_id: "claude_code",
        happened_at: "2026-12-19T14:00:00.000Z",
      },
      {
        id: "doc-e2e-2",
        title: "Playwright 端到端测试规范",
        snippet: "覆盖认证生命周期、流式虚拟滚动、移动端零溢出与工作台产物预览。",
        tool_id: "antigravity",
        happened_at: "2026-12-19T15:00:00.000Z",
      },
    ];
    const results = q
      ? passages.filter(
          (p) => p.title.toLowerCase().includes(q) || p.snippet.toLowerCase().includes(q),
        )
      : passages;
    return sendJson(res, 200, { results, semantic_used: true, rerank_used: true });
  }
  if (pathname === "/api/profile" && method === "GET") {
    return sendJson(res, 200, {
      published: null,
      draft: null,
      history: [],
      targets: [],
      devices: [],
    });
  }

  // Generic safe empty responses for auxiliary dashboard/sidebar/memory endpoints
  if (pathname === "/api/projects") return sendJson(res, 200, []);
  if (pathname === "/api/notifications" || pathname === "/api/notifications/feed" || pathname === "/api/notify/feed") {
    return sendJson(res, 200, []);
  }
  if (pathname === "/api/memory" || pathname === "/api/memory/list") return sendJson(res, 200, { items: [], total: 0 });
  if (pathname === "/api/memory/profile") return sendJson(res, 200, { profile: {}, updated_at: null });
  if (pathname === "/api/documents") return sendJson(res, 200, { items: [], total: 0 });
  if (pathname.startsWith("/api/documents/")) {
    const docId = pathname.split("/").pop();
    if (pathname.endsWith("/backlinks")) {
      return sendJson(res, 200, { entities: [], related_documents: [] });
    }
    return sendJson(res, 200, {
      id: docId,
      title: "E2E 文档详情验证",
      relative_path: "notes/e2e-doc.md",
      category: "note",
      content_type: "markdown",
      file_size_bytes: 512,
      tool_id: "claude_code",
      content: "# E2E 文档标题\n\n这是文档详情页的端到端渲染内容。",
      ai_summary: null,
      metadata: {},
      synced_at: "2026-12-19T12:00:00.000Z",
      created_at: "2026-12-19T12:00:00.000Z",
    });
  }

  return sendJson(res, 200, { ok: true, items: [] });
}

function proxyToNext(req, res) {
  const upstream = http.request(
    {
      hostname: "127.0.0.1",
      port: NEXT_PORT,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        host: `127.0.0.1:${GATEWAY_PORT}`,
      },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end(`Next upstream error: ${err.message}`);
  });
  req.pipe(upstream);
}

async function main() {
  const serverJs = ensureStandaloneAssets();
  const nextProc = spawn(process.execPath, [serverJs], {
    cwd: dirname(serverJs),
    env: {
      ...process.env,
      PORT: String(NEXT_PORT),
      HOSTNAME: "127.0.0.1",
      NODE_ENV: "production",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  nextProc.stderr.on("data", (d) => process.stderr.write(d));

  const shutdown = () => {
    try {
      nextProc.kill("SIGTERM");
    } catch {
      // ignore on exit
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await waitForUrl(`http://127.0.0.1:${NEXT_PORT}/privacy`);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${GATEWAY_PORT}`);
    if (url.pathname.startsWith("/api/") || url.pathname === "/health" || url.pathname === "/health/ready") {
      void handleApi(req, res, url);
      return;
    }
    proxyToNext(req, res);
  });

  server.listen(GATEWAY_PORT, "127.0.0.1", () => {
    console.log(`[e2e-server] Gateway ready at http://127.0.0.1:${GATEWAY_PORT} (Next.js at :${NEXT_PORT})`);
  });
}

main().catch((err) => {
  console.error("[e2e-server] fatal:", err);
  process.exit(1);
});
