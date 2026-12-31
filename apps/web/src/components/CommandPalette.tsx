"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { type AskConversationSummary, SearchHit, getApiBase, authFetch, openServerSwitchModal, invalidateApiCache } from "@/lib/api-client";
import { getCachedConversations } from "@/lib/ask/cache";
import { getLastAskHref } from "@/lib/ask/last-conversation";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useI18n } from "@/lib/i18n";
import { useDevice } from "@/lib/device-context";
import { buildRemoteDesktopHref, getCurrentRelativeHref } from "@/lib/remote-desktop/navigation";
import { useTheme } from "@/lib/theme-context";
import { Icon, ToolGlyph, type IconName } from "@/components/aurora/Icon";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const RECENT_KEY = "dr_recent_searches";
const MAX_RECENT = 6;
const DEBOUNCE_MS = 220;

function stripMarkdownForSnippet(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|\s)#{1,6}\s+/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\n)>\s?/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function pushRecent(q: string) {
  try {
    const next = [q, ...loadRecent().filter((x) => x !== q)].slice(0, MAX_RECENT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch (err) { logWebDiagIfUnexpected("CommandPalette:pushRecent", err); }
}

interface PaletteAction {
  id: string;
  category: "action" | "jump";
  title: string;
  subtitle: string;
  icon: string;
  badge?: string;
  keywords: string[];
  run: () => void;
}

/**
 * Raycast-style Hierarchical Command Palette (Cmd/Ctrl + K):
 * - Tier 1: 快捷动作 Actions（新建对话、切换设备、一键清缓存、切换主题）
 * - Tier 2: 快捷直达 Jump to（认知大脑、作息节律、工作待办、个人画像、认知星云）
 * - Tier 3: 语义与文档历史搜索（Hybrid keyword + BGE-M3 语义向量融合检索）
 */
export default function CommandPalette({ initialOpen = false }: { initialOpen?: boolean } = {}) {
  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [semanticUsed, setSemanticUsed] = useState(false);
  const [settledKey, setSettledKey] = useState("");
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);
  const [recentChats, setRecentChats] = useState<AskConversationSummary[]>(() =>
    initialOpen ? getCachedConversations().slice(0, 5) : [],
  );
  const [cacheClearedTip, setCacheClearedTip] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);
  const openRef = useRef(open);

  const pathname = usePathname();
  const router = useRouter();
  const { t, locale } = useI18n();
  const { devices, selectedDeviceId } = useDevice();
  const { theme, skin, setSkin, toggleTheme } = useTheme();
  const isZh = locale === "zh-CN";

  useMobileOverlay(open);
  useDialogFocusTrap(dialogRef, open);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  const openPalette = useCallback(() => {
    setRecent(loadRecent());
    setRecentChats(getCachedConversations().slice(0, 5));
    setActive(0);
    setOpen(true);
  }, []);

  const closePalette = useCallback(() => {
    setOpen(false);
    setQuery("");
    setHits([]);
    setSettledKey("");
    setActive(0);
    setSemanticUsed(false);
    setCacheClearedTip(false);
  }, []);

  /* ── open/close on Cmd+K ─────────────────────────────────────────────── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (openRef.current) {
          closePalette();
        } else {
          openPalette();
        }
      } else if (e.key === "Escape" && openRef.current) {
        closePalette();
      }
    };
    const onCustomOpen = () => openPalette();
    window.addEventListener("keydown", onKey);
    window.addEventListener("memento:open-search", onCustomOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("memento:open-search", onCustomOpen);
    };
  }, [openPalette, closePalette]);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      if (initialOpen) {
        setRecent(loadRecent());
        setRecentChats(getCachedConversations().slice(0, 5));
      }
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, initialOpen]);

  const go = useCallback(
    (href: string) => {
      const q = query.trim();
      if (q) pushRecent(q);
      closePalette();
      router.push(href);
    },
    [query, router, closePalette]
  );

  const openRecentChat = useCallback(
    (convId: string) => {
      if (!convId) return;
      closePalette();
      if (typeof window !== "undefined" && typeof window.__memento_open_chat === "function") {
        window.__memento_open_chat(convId);
      } else {
        router.push(`/ask?id=${encodeURIComponent(convId)}`);
      }
    },
    [closePalette, router],
  );

  /* ── Tier 1 Actions & Tier 2 Jump-to Definitions ──────────────────────── */
  const staticActions = useMemo<PaletteAction[]>(() => {
    return [
      // Tier 1: 快捷动作 Actions
      {
        id: "action_new_chat",
        category: "action",
        title: isZh ? "新建会话" : "New Chat",
        subtitle: isZh ? "开启全新 AI 执事对话，重置上下文" : "Start a fresh AI conversation session",
        icon: "plus",
        badge: "⌘N",
        keywords: ["new", "chat", "ask", "新建", "对话", "会话", "提问"],
        run: () => {
          const isOnAsk = pathname === "/ask" || Boolean(pathname?.startsWith("/ask/"));
          closePalette();
          if (isOnAsk) {
            window.dispatchEvent(new CustomEvent("memento:new-chat"));
          } else {
            router.push("/ask?new=1");
          }
        },
      },
      {
        id: "action_open_quota",
        category: "action",
        title: isZh ? "查看 AI 实时额度" : "Open AI Quota Monitor",
        subtitle: isZh ? "查看 Claude Code、Codex、Antigravity 与 WorkBuddy 实时配额" : "Inspect live quota usage across Claude Code, Codex, Antigravity & WorkBuddy",
        icon: "activity",
        badge: isZh ? "额度" : "Quota",
        keywords: ["quota", "usage", "limit", "monitor", "claude", "codex", "antigravity", "workbuddy", "额度", "配额", "用量", "监控"],
        run: () => {
          closePalette();
          window.dispatchEvent(new CustomEvent("memento:open-quota"));
        },
      },
      {
        id: "action_remote_desktop",
        category: "action",
        title: isZh ? "打开远程桌面" : "Open Remote Desktop",
        subtitle: isZh ? "一键远程控制在线 Mac / Windows / Linux 设备" : "Remotely control your online Mac, Windows, or Linux devices",
        icon: "devices",
        badge: isZh ? "远控" : "Remote",
        keywords: ["remote", "desktop", "rd", "rustdesk", "screen", "control", "远程", "桌面", "远控", "屏幕", "控制"],
        run: () => {
          const onlineDevices = (Array.isArray(devices) ? devices : []).filter((d) => Boolean(d.online));
          const preferred =
            (selectedDeviceId
              ? onlineDevices.find((d) => d.device_id === selectedDeviceId || d.id === selectedDeviceId)
              : null) ?? (onlineDevices.length === 1 ? onlineDevices[0] : null);
          closePalette();
          if (preferred) {
            const targetId = preferred.device_id || preferred.id;
            router.push(
              buildRemoteDesktopHref(targetId, {
                name: preferred.name || targetId,
                from: getCurrentRelativeHref() || pathname || "/devices",
              }),
            );
          } else {
            router.push("/devices");
          }
        },
      },
      {
        id: "action_switch_device",
        category: "action",
        title: isZh ? "切换物理设备 / 服务器节点" : "Switch Device / Server",
        subtitle: isZh ? "在云端服务、本地物理机与多机集群之间切换" : "Switch between cloud node, local machines, and cluster",
        icon: "server",
        badge: "Node",
        keywords: ["server", "device", "node", "切换", "设备", "服务器", "节点", "集群"],
        run: () => {
          closePalette();
          openServerSwitchModal();
        },
      },
      {
        id: "action_clear_cache",
        category: "action",
        title: isZh ? "一键清空全局缓存" : "Clear All Caches",
        subtitle: isZh ? "清理前端 ETag / 内存响应缓存与过期会话状态" : "Invalidate client memory response cache and ETag storage",
        icon: "refresh",
        badge: "Cache",
        keywords: ["clear", "cache", "clean", "purge", "刷新", "清理", "缓存", "重置"],
        run: () => {
          invalidateApiCache();
          try {
            for (let i = localStorage.length - 1; i >= 0; i--) {
              const key = localStorage.key(i);
              if (key && (key.startsWith("dr_recent") || key.startsWith("memento_cache") || key.startsWith("ask_cache_"))) {
                localStorage.removeItem(key);
              }
            }
          } catch (err) { logWebDiagIfUnexpected("CommandPalette:run", err); }
          setCacheClearedTip(true);
          setTimeout(() => setCacheClearedTip(false), 2400);
        },
      },
      {
        id: "action_toggle_theme",
        category: "action",
        title: theme === "dark" ? (isZh ? "切换为浅色模式" : "Switch to Light Mode") : (isZh ? "切换为深色模式" : "Switch to Dark Mode"),
        subtitle: isZh ? `当前处于 ${theme === "dark" ? "深色" : "浅色"} 模式` : `Current theme: ${theme}`,
        icon: theme === "dark" ? "sun" : "moon",
        badge: "Theme",
        keywords: ["theme", "dark", "light", "color", "主题", "暗黑", "深色", "浅色", "明亮", "白天", "黑夜", "夜间"],
        run: () => {
          toggleTheme();
        },
      },
      {
        id: "action_skin_aurora",
        category: "action",
        title: isZh ? "切换风格：现代" : "Switch Style: Modern",
        subtitle: isZh ? "现代 · 日光纯白与晴空琉璃蓝" : "Modern · Sunlit white with crisp azure blue",
        icon: "sparkles",
        badge: skin === "aurora" ? (isZh ? "当前" : "Active") : "Style",
        keywords: ["skin", "aurora", "modern", "sunlit", "azure", "blue", "theme", "appearance", "皮肤", "外观", "极光", "现代", "日光", "晴空", "琉璃蓝", "风格"],
        run: () => {
          setSkin("aurora");
          closePalette();
        },
      },
      {
        id: "action_skin_arc",
        category: "action",
        title: isZh ? "切换风格：纸感" : "Switch Style: Paper",
        subtitle: isZh ? "Arc · 暖阳纸感与明亮琥珀橙" : "Arc · Warm sunlit paper with amber orange",
        icon: "sliders",
        badge: skin === "arc" ? (isZh ? "当前" : "Active") : "Style",
        keywords: ["skin", "arc", "paper", "warm", "amber", "orange", "theme", "appearance", "皮肤", "外观", "暖纸", "纸感", "暖阳", "琥珀", "风格"],
        run: () => {
          setSkin("arc");
          closePalette();
        },
      },
      {
        id: "action_skin_baseline",
        category: "action",
        title: isZh ? "切换风格：经典" : "Switch Style: Classic",
        subtitle: isZh ? "经典 · 清澈白底与翡翠祖母绿" : "Classic · Crisp daylight with bright emerald",
        icon: "layers",
        badge: skin === "baseline" ? (isZh ? "当前" : "Active") : "Style",
        keywords: ["skin", "baseline", "classic", "daylight", "emerald", "green", "theme", "appearance", "皮肤", "外观", "极简", "经典", "翡翠", "祖母绿", "风格"],
        run: () => {
          setSkin("baseline");
          closePalette();
        },
      },

      // Tier 2: 快捷直达 Jump to (all primary sections)
      {
        id: "jump_ask",
        category: "jump",
        title: isZh ? "认知大脑 / AI 执事" : "Cognitive Brain / AI Butler",
        subtitle: isZh ? "多智能体协同、物理机实时交互与前置心领神会" : "Multi-agent orchestration, live execution & resonance",
        icon: "terminal",
        badge: "/ask",
        keywords: ["ask", "brain", "agent", "claude", "antigravity", "codex", "大脑", "执事", "对话"],
        run: () => go(getLastAskHref()),
      },
      {
        id: "jump_daily",
        category: "jump",
        title: isZh ? "作息节律 / 梦境日报" : "Circadian Rhythm / Daily Reports",
        subtitle: isZh ? "每日自动化总结、心智进化记录与工作时间线" : "Nightly dreaming summaries & daily activity timeline",
        icon: "calendar",
        badge: "/daily",
        keywords: ["daily", "rhythm", "dream", "timeline", "作息", "节律", "日报", "梦境", "时间线"],
        run: () => go("/daily"),
      },
      {
        id: "jump_tasks",
        category: "jump",
        title: isZh ? "跨机派活 / 任务调度" : "Dispatch / Multi-Device Tasks",
        subtitle: isZh ? "多机分布式任务追踪、资产沉淀与执行历史" : "Distributed tasks tracking & remote execution",
        icon: "zap",
        badge: "/tasks",
        keywords: ["task", "tasks", "dispatch", "job", "派活", "任务", "调度"],
        run: () => go("/tasks"),
      },
      {
        id: "jump_plans",
        category: "jump",
        title: isZh ? "协作任务 / 编排计划" : "Collaborative Plans",
        subtitle: isZh ? "多智能体拆解、按额度排程与跨设备协同推进" : "Multi-agent planning & quota-aware scheduling",
        icon: "layers",
        badge: "/plans",
        keywords: ["plan", "plans", "collab", "orchestrate", "协作", "计划", "编排", "多机"],
        run: () => go("/plans"),
      },
      {
        id: "jump_projects",
        category: "jump",
        title: isZh ? "项目工程 / 代码蓝图" : "Projects & Blueprints",
        subtitle: isZh ? "跨设备项目总览、时间线与业务/代码蓝图" : "Project overview, timelines & engineering blueprints",
        icon: "folder",
        badge: "/projects",
        keywords: ["project", "projects", "repo", "blueprint", "项目", "工程", "代码", "蓝图"],
        run: () => go("/projects"),
      },
      {
        id: "jump_devices",
        category: "jump",
        title: isZh ? "我的设备 / 在线节点" : "My Devices / Nodes",
        subtitle: isZh ? "查看各端在线状态、采集心跳与环境指纹" : "Manage connected machines, heartbeats & environments",
        icon: "devices",
        badge: "/devices",
        keywords: ["device", "devices", "machine", "node", "设备", "机器", "电脑", "手机"],
        run: () => go("/devices"),
      },
      {
        id: "jump_memory_nebula",
        category: "jump",
        title: isZh ? "认知星云 / 知识图谱" : "Cognitive Nebula / Knowledge Graph",
        subtitle: isZh ? "3D 记忆实体网络、历史踩坑防线与知识拓扑" : "3D memory galaxy, entity network & failure defense",
        icon: "brain",
        badge: "/memory",
        keywords: ["memory", "nebula", "galaxy", "graph", "entity", "星云", "图谱", "记忆", "实体", "星系"],
        run: () => go("/memory"),
      },
      {
        id: "jump_persona",
        category: "jump",
        title: isZh ? "数字分身 / 个人画像" : "Digital Twin / Persona",
        subtitle: isZh ? "3D 数字形象舞台、终身铁律与个性化偏好" : "3D persona stage, iron rules & preferences",
        icon: "user",
        badge: "/memory/persona",
        keywords: ["persona", "avatar", "twin", "rules", "分身", "画像", "形象", "铁律"],
        run: () => go("/memory/persona"),
      },
      {
        id: "jump_skills",
        category: "jump",
        title: isZh ? "技能进化 / 技能中心" : "Skill Evolution / Skills",
        subtitle: isZh ? "自动沉淀的高胜率工作流与跨工具复用技能" : "Self-evolving workflows & reusable agent skills",
        icon: "sparkles",
        badge: "/skills",
        keywords: ["skill", "skills", "workflow", "技能", "进化", "工作流"],
        run: () => go("/skills"),
      },
      {
        id: "jump_studio",
        category: "jump",
        title: isZh ? "演播台 / 短剧制片" : "Studio / Production",
        subtitle: isZh ? "多镜分镜制作、配音渲染与成片发布" : "Storyboard, audio synthesis & video production",
        icon: "film",
        badge: "/studio",
        keywords: ["studio", "video", "film", "filmkit", "演播台", "视频", "短剧", "制片"],
        run: () => go("/studio"),
      },
      {
        id: "jump_inbox",
        category: "jump",
        title: isZh ? "工作待办 / 收件箱" : "Work Inbox / Todos",
        subtitle: isZh ? "跟进待办事项、定时任务与收到的分享" : "Todos, scheduled prompts & received shares",
        icon: "inbox",
        badge: "/inbox",
        keywords: ["inbox", "todo", "todos", "share", "待办", "收件箱", "分享", "提醒"],
        run: () => go("/inbox"),
      },
      {
        id: "jump_overview",
        category: "jump",
        title: isZh ? "全景总览 / 控制台" : "Executive Overview",
        subtitle: isZh ? "核心指标、近期动态与系统运行概览" : "Metrics overview, recent activity & quick status",
        icon: "grid",
        badge: "/app",
        keywords: ["app", "overview", "dashboard", "home", "总览", "首页", "看板", "控制台"],
        run: () => go("/app"),
      },
      {
        id: "jump_plugins",
        category: "jump",
        title: isZh ? "插件市场 / 扩展能力" : "Plugins Marketplace",
        subtitle: isZh ? "管理微信公众号分发、演播台等扩展插件" : "Configure extensions & content distribution plugins",
        icon: "box",
        badge: "/plugins",
        keywords: ["plugin", "plugins", "extension", "market", "插件", "扩展", "市场"],
        run: () => go("/plugins"),
      },
      {
        id: "jump_profile",
        category: "jump",
        title: isZh ? "个人设置 / 账号安全" : "Personal Settings / Profile",
        subtitle: isZh ? "大模型配置、服务器连接、数据备份与账号管理" : "LLM config, server node, backup & account settings",
        icon: "settings",
        badge: "/profile",
        keywords: ["profile", "settings", "account", "llm", "设置", "个人", "账号", "模型", "备份"],
        run: () => go("/profile"),
      },
    ];
  }, [isZh, theme, skin, setSkin, toggleTheme, go, closePalette, pathname, router, devices, selectedDeviceId]);

  /* ── Filter actions & jump items based on query ───────────────────────── */
  const cleanQ = query.trim().toLowerCase();

  const matchingActions = useMemo(() => {
    if (!cleanQ) return staticActions.filter((a) => a.category === "action");
    return staticActions
      .filter((a) => a.category === "action")
      .filter(
        (a) =>
          a.title.toLowerCase().includes(cleanQ) ||
          a.subtitle.toLowerCase().includes(cleanQ) ||
          a.keywords.some((k) => k.includes(cleanQ))
      );
  }, [cleanQ, staticActions]);

  const matchingJumps = useMemo(() => {
    if (!cleanQ) return staticActions.filter((a) => a.category === "jump");
    return staticActions
      .filter((a) => a.category === "jump")
      .filter(
        (a) =>
          a.title.toLowerCase().includes(cleanQ) ||
          a.subtitle.toLowerCase().includes(cleanQ) ||
          a.keywords.some((k) => k.includes(cleanQ))
      );
  }, [cleanQ, staticActions]);

  const trimmedQuery = query.trim();
  const searchKey = trimmedQuery ? `${selectedDeviceId ?? ""}::${trimmedQuery}` : "";
  const visibleHits = useMemo(() => (trimmedQuery ? hits : []), [trimmedQuery, hits]);
  const visibleSemanticUsed = Boolean(trimmedQuery) && semanticUsed;
  const loading = Boolean(searchKey) && settledKey !== searchKey;

  /* ── debounced search for Tier 3 ─────────────────────────────────────── */
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      seqRef.current += 1;
      return;
    }
    const key = `${selectedDeviceId ?? ""}::${q}`;
    const seq = ++seqRef.current;
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q, offset: "0", limit: "6" });
        if (selectedDeviceId) params.set("device_id", selectedDeviceId);
        const res = await authFetch(`${getApiBase()}/api/search?${params}`);
        const data = await res.json();
        if (seq !== seqRef.current) return;
        setHits(data.results ?? []);
        setSemanticUsed(Boolean(data.semantic_used));
        setActive(0);
      } catch {
        if (seq === seqRef.current) setHits([]);
      } finally {
        if (seq === seqRef.current) setSettledKey(key);
      }
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, selectedDeviceId]);

  /* ── Flat selectable items for 1:1 arrow keyboard navigation ─────────── */
  interface FlatItem {
    id: string;
    onExecute: () => void;
  }

  const visibleRecentChats = useMemo(
    () => (cleanQ ? [] : recentChats.slice(0, 5)),
    [cleanQ, recentChats],
  );

  const flatItems = useMemo<FlatItem[]>(() => {
    const items: FlatItem[] = [];

    // 0. Recent cached /ask conversations (when empty query)
    for (const c of visibleRecentChats) {
      items.push({
        id: `recent_chat_${c.id}`,
        onExecute: () => openRecentChat(c.id),
      });
    }

    // 1. Actions
    for (const a of matchingActions) {
      items.push({ id: a.id, onExecute: a.run });
    }

    // 2. Jump to
    for (const j of matchingJumps) {
      items.push({ id: j.id, onExecute: j.run });
    }

    // 3. Ask AI Prompt (when query is present)
    if (cleanQ) {
      items.push({
        id: "ask_ai_card",
        onExecute: () => go(`/ask?q=${encodeURIComponent(query.trim())}`),
      });
    }

    // 4. Hits
    for (const h of visibleHits) {
      items.push({
        id: `hit_${h.id}`,
        onExecute: () => go(`/documents/${h.id}`),
      });
    }

    // 5. View all footer
    if (cleanQ && (visibleHits.length > 0 || matchingActions.length + matchingJumps.length > 0)) {
      items.push({
        id: "view_all_footer",
        onExecute: () => go(`/ask?q=${encodeURIComponent(query.trim())}`),
      });
    }

    return items;
  }, [visibleRecentChats, openRecentChat, matchingActions, matchingJumps, cleanQ, visibleHits, go, query]);

  /* ── keyboard nav within the flattened list ──────────────────────────── */
  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const max = flatItems.length;
    if (max === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % max);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + max) % max);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (flatItems[active]) {
        flatItems[active].onExecute();
      } else if (query.trim()) {
        go(`/ask?q=${encodeURIComponent(query.trim())}`);
      }
    }
  };

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-flat-idx="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const showRecent = !query.trim() && recent.length > 0;
  let runningFlatIndex = 0;

  return (
    <div
      onClick={closePalette}
      className="memento-backdrop-scrim memento-fade-in fixed inset-0 z-[300] flex items-start justify-center bg-black/45"
      style={{
        padding: "min(10dvh, 80px) 16px calc(16px + var(--memento-tabbar-inset, 0px))",
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={isZh ? "命令面板与全局搜索" : "Command Palette"}
        onClick={(e) => e.stopPropagation()}
        className="memento-popover-solid memento-pop-in w-full max-w-[680px] rounded-[20px] overflow-hidden border border-[var(--aurora-border-strong)] flex flex-col"
        style={{
          padding: 0,
          maxHeight: "min(76dvh, calc(100dvh - 96px - var(--memento-tabbar-inset, 0px)))",
          background: "var(--aurora-surface-solid)",
        }}
      >
        {/* Search Input Bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "16px 18px",
            borderBottom: "1px solid var(--aurora-border)",
          }}
        >
          <Icon name="search" size={18} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onInputKey}
            placeholder={isZh ? "输入命令、搜索记忆、直达功能或向 AI 提问..." : "Type a command, jump to, or ask memory..."}
            style={{
              flex: 1,
              background: "transparent",
              border: "none",
              outline: "none",
              fontSize: 15.5,
              color: "var(--aurora-fg1)",
            }}
          />
          {cacheClearedTip && (
            <span
              style={{
                fontSize: 11.5,
                color: "var(--aurora-success)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "2px 8px",
                borderRadius: 6,
                background: "var(--aurora-success-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)",
              }}
            >
              <Icon name="check" size={12} />
              {isZh ? "缓存已清空" : "Cache Cleared"}
            </span>
          )}
          {loading && (
            <span style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>{t.palette.searching}</span>
          )}
          {!loading && visibleSemanticUsed && (
            <span
              className="hidden sm:inline-flex"
              style={{
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                padding: "2px 7px",
                borderRadius: 6,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg2)",
                fontWeight: 500,
              }}
            >
              <Icon name="sparkles" size={12} />
              {isZh ? "语义向量激活" : "Semantic"}
            </span>
          )}
          <button
            type="button"
            onClick={closePalette}
            aria-label={isZh ? "关闭命令面板" : "Close command palette"}
            className="memento-touch-target flex h-9 w-9 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors shrink-0 cursor-pointer"
            style={{ background: "transparent", border: "none" }}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        {/* Scrollable Command & Result List */}
        <div ref={listRef} style={{ overflowY: "auto", flex: 1, padding: "8px 0" }}>
          {/* Recent searches pills (when empty query) */}
          {showRecent && (
            <div style={{ padding: "8px 18px 12px 18px", borderBottom: "1px solid var(--aurora-border)" }}>
              <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginBottom: 8, fontWeight: 500, letterSpacing: "0.02em" }}>
                {t.palette.recent}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {recent.map((r) => (
                  <button
                    key={r}
                    onClick={() => {
                      setQuery(r);
                      setActive(0);
                    }}
                    style={{
                      border: "1px solid var(--aurora-border)",
                      background: "var(--aurora-surface-solid)",
                      borderRadius: 999,
                      padding: "4px 10px",
                      fontSize: 12,
                      color: "var(--aurora-fg2)",
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                    }}
                  >
                    <Icon name="clock" size={11} style={{ opacity: 0.6 }} />
                    {r}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Recent cached /ask conversations (when empty query) */}
          {visibleRecentChats.length > 0 && (
            <div style={{ marginBottom: 6 }} data-testid="palette-recent-chats">
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--aurora-fg4)",
                  padding: "8px 18px 4px 18px",
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                }}
              >
                {isZh ? "最近对话 · Recent Chats" : "Recent Chats"}
              </div>
              {visibleRecentChats.map((conv) => {
                const idx = runningFlatIndex++;
                const isSelected = active === idx;
                const label = conv.title?.trim() || (isZh ? "未命名对话" : "Untitled chat");
                const metaParts = [conv.project_title, conv.device_name].filter(Boolean);
                return (
                  <div
                    key={conv.id}
                    data-flat-idx={idx}
                    data-recent-chat-id={conv.id}
                    onClick={() => openRecentChat(conv.id)}
                    onMouseEnter={() => setActive(idx)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      margin: "0 8px",
                      padding: "8px 10px",
                      borderRadius: 10,
                      border: isSelected ? "1px solid var(--aurora-border)" : "1px solid transparent",
                      cursor: "pointer",
                      background: isSelected ? "var(--aurora-nav-active-bg)" : "transparent",
                      transition: "background-color 120ms ease, border-color 120ms ease",
                    }}
                  >
                    <div
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        background: isSelected ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        color: isSelected ? "var(--aurora-send-fg)" : "var(--aurora-fg2)",
                        transition: "background-color 120ms ease, color 120ms ease",
                      }}
                    >
                      <Icon name="message" size={14} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13.5, color: "var(--aurora-fg1)", fontWeight: 500 }} className="truncate">
                        {label}
                      </div>
                      {metaParts.length > 0 && (
                        <div style={{ fontSize: 11.5, color: "var(--aurora-fg4)" }} className="truncate tabular-nums">
                          {metaParts.join(" · ")}
                        </div>
                      )}
                    </div>
                    <span
                      className="tabular-nums"
                      style={{
                        fontSize: 11,
                        padding: "2px 7px",
                        borderRadius: 6,
                        background: "var(--aurora-chip)",
                        border: "1px solid var(--aurora-border)",
                        color: "var(--aurora-fg2)",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {isZh ? "0ms 切换" : "Jump"}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Tier 1: 快捷动作 Actions */}
          {matchingActions.length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--aurora-fg4)",
                  padding: "8px 18px 4px 18px",
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                }}
              >
                {isZh ? "快捷动作 · Actions" : "Actions"}
              </div>
              {matchingActions.map((action) => {
                const idx = runningFlatIndex++;
                const isSelected = active === idx;
                return (
                  <div
                    key={action.id}
                    data-flat-idx={idx}
                    onClick={action.run}
                    onMouseEnter={() => setActive(idx)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      margin: "0 8px",
                      padding: "8px 10px",
                      borderRadius: 10,
                      border: isSelected ? "1px solid var(--aurora-border)" : "1px solid transparent",
                      cursor: "pointer",
                      background: isSelected ? "var(--aurora-nav-active-bg)" : "transparent",
                      transition: "background-color 120ms ease, border-color 120ms ease",
                    }}
                  >
                    <div
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        background: isSelected ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        color: isSelected ? "var(--aurora-send-fg)" : "var(--aurora-fg2)",
                        transition: "background-color 120ms ease, color 120ms ease",
                      }}
                    >
                      <Icon name={action.icon as IconName} size={15} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13.5, color: "var(--aurora-fg1)", fontWeight: 500 }} className="truncate">
                        {action.title}
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--aurora-fg4)" }} className="truncate">
                        {action.subtitle}
                      </div>
                    </div>
                    {action.badge && (
                      <span
                        className="tabular-nums"
                        style={{
                          fontSize: 11,
                          padding: "2px 7px",
                          borderRadius: 6,
                          background: "var(--aurora-chip)",
                          border: "1px solid var(--aurora-border)",
                          color: "var(--aurora-fg2)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {action.badge}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Tier 2: 快捷直达 Jump to */}
          {matchingJumps.length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--aurora-fg4)",
                  padding: "8px 18px 4px 18px",
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                }}
              >
                {isZh ? "快捷直达 · Jump to" : "Jump to"}
              </div>
              {matchingJumps.map((jump) => {
                const idx = runningFlatIndex++;
                const isSelected = active === idx;
                return (
                  <div
                    key={jump.id}
                    data-flat-idx={idx}
                    onClick={jump.run}
                    onMouseEnter={() => setActive(idx)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      margin: "0 8px",
                      padding: "8px 10px",
                      borderRadius: 10,
                      border: isSelected ? "1px solid var(--aurora-border)" : "1px solid transparent",
                      cursor: "pointer",
                      background: isSelected ? "var(--aurora-nav-active-bg)" : "transparent",
                      transition: "background-color 120ms ease, border-color 120ms ease",
                    }}
                  >
                    <div
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        background: isSelected ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        color: isSelected ? "var(--aurora-send-fg)" : "var(--aurora-fg2)",
                        transition: "background-color 120ms ease, color 120ms ease",
                      }}
                    >
                      <Icon name={jump.icon as IconName} size={15} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13.5, color: "var(--aurora-fg1)", fontWeight: 500 }} className="truncate">
                        {jump.title}
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--aurora-fg4)" }} className="truncate">
                        {jump.subtitle}
                      </div>
                    </div>
                    <span
                      className="tabular-nums"
                      style={{
                        fontSize: 11,
                        padding: "2px 7px",
                        borderRadius: 6,
                        background: "var(--aurora-chip)",
                        border: "1px solid var(--aurora-border)",
                        color: "var(--aurora-fg2)",
                        fontFamily: "var(--font-mono)",
                      }}
                    >
                      {jump.badge}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Ask AI Prompt Card (when query typed) */}
          {cleanQ && (
            <div style={{ margin: "6px 0 8px 0" }}>
              {(() => {
                const idx = runningFlatIndex++;
                const isSelected = active === idx;
                return (
                  <div
                    data-flat-idx={idx}
                    onClick={() => go(`/ask?q=${encodeURIComponent(query.trim())}`)}
                    onMouseEnter={() => setActive(idx)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      margin: "0 8px",
                      padding: "10px 10px",
                      borderRadius: 12,
                      cursor: "pointer",
                      background: isSelected ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
                      border: isSelected ? "1px solid var(--aurora-border-strong)" : "1px solid var(--aurora-border)",
                      transition: "background-color 120ms ease, border-color 120ms ease",
                    }}
                  >
                    <div
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        background: "var(--aurora-send-bg)",
                        color: "var(--aurora-send-fg)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      <Icon name="sparkles" size={14} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13.5, color: "var(--aurora-fg1)", fontWeight: 500 }} className="truncate">
                        {isZh ? "向 AI 执事提问：" : "Ask AI Deacon: "}
                        <span style={{ fontWeight: 600, color: "var(--aurora-fg1)" }}>“{query.trim()}”</span>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--aurora-fg4)" }}>
                        {isZh ? "结合多智能体与记忆库进行心领神会与深度推理" : "Reason with core memories and multi-agent context"}
                      </div>
                    </div>
                    <span
                      style={{
                        fontSize: 11,
                        padding: "2px 8px",
                        borderRadius: 6,
                        background: "var(--aurora-surface-solid)",
                        border: "1px solid var(--aurora-border)",
                        color: "var(--aurora-fg2)",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {isZh ? "问记忆 ↵" : "Ask ↵"}
                    </span>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Tier 3: 语义与文档历史搜索 Hits */}
          {visibleHits.length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--aurora-fg4)",
                  padding: "8px 18px 4px 18px",
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                }}
              >
                {isZh ? "文档与会话记忆 · Search Results" : "Documents & Memories"}
              </div>
              {visibleHits.map((h) => {
                const idx = runningFlatIndex++;
                const isSelected = active === idx;
                return (
                  <div
                    key={h.id}
                    data-flat-idx={idx}
                    onClick={() => go(`/documents/${h.id}`)}
                    onMouseEnter={() => setActive(idx)}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 12,
                      margin: "0 8px",
                      padding: "8px 10px",
                      borderRadius: 10,
                      border: isSelected ? "1px solid var(--aurora-border)" : "1px solid transparent",
                      cursor: "pointer",
                      background: isSelected ? "var(--aurora-nav-active-bg)" : "transparent",
                      transition: "background-color 120ms ease, border-color 120ms ease",
                    }}
                  >
                    <ToolGlyph id={h.tool_id} size={22} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          fontSize: 13.5,
                          color: "var(--aurora-fg1)",
                          fontWeight: 500,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {h.title || h.relative_path}
                      </div>
                      {h.snippet && (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: "var(--aurora-fg3)",
                            lineHeight: 1.5,
                            maxHeight: 34,
                            overflow: "hidden",
                          }}
                        >
                          {stripMarkdownForSnippet(h.snippet).slice(0, 160)}
                        </div>
                      )}
                    </div>
                    {h.matched_semantically && (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          fontSize: 10.5,
                          color: "var(--aurora-fg2)",
                          padding: "2px 6px",
                          borderRadius: 4,
                          background: "var(--aurora-chip)",
                          border: "1px solid var(--aurora-border)",
                          marginTop: 2,
                        }}
                      >
                        <Icon name="sparkles" size={11} />
                        {isZh ? "语义" : "Vector"}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* No results banner */}
          {cleanQ && !loading && visibleHits.length === 0 && matchingActions.length === 0 && matchingJumps.length === 0 && (
            <div style={{ padding: "28px 18px", textAlign: "center", fontSize: 13, color: "var(--aurora-fg4)" }}>
              {t.palette.noResults}
            </div>
          )}

          {/* View all search results footer */}
          {cleanQ && (visibleHits.length > 0 || matchingActions.length + matchingJumps.length > 0) && (
            (() => {
              const idx = runningFlatIndex++;
              const isSelected = active === idx;
              return (
                <div
                  data-flat-idx={idx}
                  onClick={() => go(`/ask?q=${encodeURIComponent(query.trim())}`)}
                  onMouseEnter={() => setActive(idx)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    margin: "4px 8px 0",
                    padding: "8px 10px",
                    borderRadius: 10,
                    cursor: "pointer",
                    border: isSelected ? "1px solid var(--aurora-border)" : "1px solid transparent",
                    fontSize: 12.5,
                    color: "var(--aurora-fg2)",
                    background: isSelected ? "var(--aurora-nav-active-bg)" : "transparent",
                    transition: "background-color 120ms ease, border-color 120ms ease",
                  }}
                >
                  <Icon name="grid" size={13} />
                  {t.palette.viewAll}
                </div>
              );
            })()
          )}
        </div>

        {/* Footer shortcuts helper with tactile physical keycaps */}
        <div
          className="flex items-center justify-between gap-2 px-4 py-2.5 border-t border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)]/60 text-[11px] text-[var(--aurora-fg4)]"
        >
          <div className="hidden sm:flex items-center gap-3.5 min-w-0">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-flex items-center gap-0.5">
                <kbd className="memento-kbd">↑</kbd>
                <kbd className="memento-kbd">↓</kbd>
              </span>
              <span>{isZh ? "选择" : "Navigate"}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd className="memento-kbd">↵</kbd>
              <span>{isZh ? "执行" : "Open"}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd className="memento-kbd">ESC</kbd>
              <span>{isZh ? "关闭" : "Close"}</span>
            </span>
          </div>
          <span className="sm:hidden truncate">{t.palette.hint}</span>
          <span className="hidden sm:inline shrink-0 tabular-nums" style={{ opacity: 0.8 }}>
            {isZh ? `${flatItems.length} 项可用 · 分层指令中心` : `${flatItems.length} items · Command Center`}
          </span>
          <button
            type="button"
            onClick={closePalette}
            className="sm:hidden shrink-0 px-2.5 py-1 rounded-lg text-[11.5px] font-medium"
            style={{
              background: "var(--aurora-chip)",
              color: "var(--aurora-fg1)",
              border: "1px solid var(--aurora-border)",
              cursor: "pointer",
            }}
          >
            {isZh ? "关闭" : "Close"}
          </button>
        </div>
      </div>
    </div>
  );
}
