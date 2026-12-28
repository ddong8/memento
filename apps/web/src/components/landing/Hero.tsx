"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, type PublicStats } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n, type Locale } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import { SUPPORTED_TOOLS } from "./tools-data";
import styles from "./Landing.module.css";

const featuredIds = [
  "claude_code",
  "claude_desktop",
  "chatgpt",
  "gemini_app",
  "antigravity",
  "codex",
  "cursor",
] as const;
const featured = featuredIds
  .map(id => SUPPORTED_TOOLS.find(tool => tool.id === id))
  .filter((tool): tool is (typeof SUPPORTED_TOOLS)[number] => Boolean(tool));

type StageViewKey = "memory" | "skills" | "persona" | "devices" | "remote_mcp";

interface StageView {
  label: string;
  caption: string;
  image: string;
  alt: string;
}

const SCENARIOS_BY_LOCALE: Record<Locale, Record<StageViewKey, StageView>> = {
  "zh-CN": {
    memory: {
      label: "3D 认知图谱",
      caption: "按项目、技术和规则查看记忆之间的关联，用关键词或自然语言找回决策依据。",
      image: "/landing/shot-memory.webp",
      alt: "Memento 3D 长期记忆知识图谱实景",
    },
    skills: {
      label: "技能库",
      caption: "每晚自动复盘会话提炼可复用 Skills，同步写入 Claude Code、Codex、Antigravity 与 WorkBuddy。",
      image: "/landing/shot-skills.webp",
      alt: "Memento 技能自动进化 3D 星系视图",
    },
    persona: {
      label: "个人画像",
      caption: "设置你的 3D 形象、沟通偏好和开发规范，在不同 AI 工具中沿用同一套习惯。",
      image: "/landing/shot-persona.webp",
      alt: "Memento 3D 个人画像与数字分身",
    },
    devices: {
      label: "设备管理",
      caption: "查看各台电脑的在线状态和可用额度，选好设备就能远程发起任务。",
      image: "/landing/shot-devices.webp",
      alt: "Memento 多设备采集与在线调度控制台",
    },
    remote_mcp: {
      label: "远程 MCP 与导入",
      caption: "通过统一 OAuth 2.1 远程 MCP 连接 Claude、ChatGPT 与 Gemini 桌面/网页端，支持一键独立吊销与百兆官方导出包预览导入。",
      image: "/landing/shot-remote-mcp.webp",
      alt: "Memento 远程 MCP 连接中心与官方聊天导出导入界面",
    },
  },
  "en-US": {
    memory: {
      label: "3D Memory Graph",
      caption: "BGE-M3 vectors and bilingual full-text search building a living graph of projects, tools, and rules.",
      image: "/landing/shot-memory.webp",
      alt: "Memento 3D long-term knowledge graph",
    },
    skills: {
      label: "Skills Galaxy",
      caption: "Nightly reviews distill proven workflows into reusable skills synced across Claude Code, Codex, Antigravity, and WorkBuddy.",
      image: "/landing/shot-skills.webp",
      alt: "Memento 3D evolving skills galaxy",
    },
    persona: {
      label: "3D Persona Twin",
      caption: "Shape your 3D avatar and resident engineering rules once, synced automatically to every AI tool.",
      image: "/landing/shot-persona.webp",
      alt: "Memento 3D persona digital twin",
    },
    devices: {
      label: "Multi-Device Fleet",
      caption: "Incremental sync, live quota probing, and remote agent dispatch across macOS, Windows, and Linux.",
      image: "/landing/shot-devices.webp",
      alt: "Memento multi-device collector and dispatch console",
    },
    remote_mcp: {
      label: "Remote MCP & Import",
      caption: "Connect Claude, ChatGPT, and Gemini desktop/web apps over OAuth 2.1 Streamable HTTP MCP with independent token revocation and selective-ZIP export preview.",
      image: "/landing/shot-remote-mcp.webp",
      alt: "Memento Remote MCP hub and official chat export importer",
    },
  },
};

export function Hero() {
  const { t: { landing: copy } } = useI18n();
  const { token, loading } = useAuth();
  return (
    <>
      <section className={styles.intro}>
        <div className={styles.hero}>
          <div className={styles.copy}>
            <a href="#features" className={styles.tag}>
              <Icon name="sparkles" size={16} />{copy.hero_tag}
              <Icon name="chevron_right" size={14} />
            </a>
            <h1>{copy.hero_title} <span>{copy.hero_emphasis}</span></h1>
            <p>{copy.hero_sub}</p>
            <div className={styles.actions}>
              {!loading && token ? (
                <Link href="/ask">{copy.cta_dashboard}<Icon name="arrow_right" size={17} /></Link>
              ) : (
                <a href="#desktop"><Icon name="download" size={18} />{copy.cta_install}</a>
              )}
              <a href="#video"><Icon name="play" size={17} />{copy.cta_video}</a>
            </div>
            <small>{copy.hero_platforms}</small>
          </div>
          <img className={styles.loop} alt="" width={1152} height={792} fetchPriority="high"
            src="/landing/memory-loop.webp"
            srcSet="/landing/memory-loop-sm.webp 648w, /landing/memory-loop.webp 1152w"
            sizes="(max-width: 760px) 95vw, (max-width: 1280px) 53vw, 680px" />
        </div>
        <div className={styles.tools} style={{ flexWrap: "wrap", rowGap: 14 }}>
          {featured.map(tool => (
            <span key={tool.id} style={{ whiteSpace: "nowrap" }}>
              <BrandMark id={tool.id} size={24} colored={tool.id !== "cursor"} />{tool.name}
            </span>
          ))}
          <a href="#tools" style={{ whiteSpace: "nowrap" }}>{copy.hero_tools}<Icon name="arrow_right" size={15} /></a>
        </div>
      </section>
      <ProductTour />
    </>
  );
}

function ProductTour() {
  const { t: { landing: copy, common }, locale } = useI18n();
  const [stats, setStats] = useState<PublicStats | null>(null);
  const [view, setView] = useState<StageViewKey>("memory");
  const dialog = useRef<HTMLDialogElement>(null);
  const views = SCENARIOS_BY_LOCALE[locale];
  const current = views[view];

  useEffect(() => {
    api.getPublicStats().then(setStats).catch((err) => {
      logWebDiag("landing.public_stats_failed", err);
    });
  }, []);

  return (
    <section id="tour" className={styles.tour}>
      <div className={styles.tourCopy}>
        <h2>{copy.tour_title}</h2>
        <div className={styles.options} role="group" aria-label={copy.nav_tour}>
          {(Object.keys(views) as StageViewKey[]).map(key => (
            <button key={key} type="button" aria-pressed={key === view}
              onClick={() => setView(key)}>
              {views[key].label}<Icon name="chevron_right" size={16} />
            </button>
          ))}
        </div>
        <p aria-live="polite">{current.caption}</p>
      </div>
      <div>
        <button type="button" className={styles.preview} aria-label={copy.tour_zoom}
          aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
          <img src={current.image} alt={current.alt} loading="lazy" />
          <span><Icon name="maximize" size={16} /></span>
        </button>
        {typeof stats?.total_documents === "number" && (
          <div className={styles.stats}>
            <span>{stats.total_documents.toLocaleString(locale)} {copy.stats_files}</span>
            <span>{(stats.total_devices ?? 0).toLocaleString(locale)} {copy.stats_devices}</span>
            <span>{(stats.total_messages ?? 0).toLocaleString(locale)} {copy.stats_messages}</span>
          </div>
        )}
      </div>
      <dialog ref={dialog} className={styles.zoom} aria-label={current.alt}
        onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
        <button type="button" aria-label={common.close} onClick={() => dialog.current?.close()}>
          <Icon name="close" size={20} />
        </button>
        <div><img src={current.image} alt={current.alt} loading="lazy" /></div>
      </dialog>
    </section>
  );
}
