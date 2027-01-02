"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";
import { api, type DeviceSummary } from "@/lib/api-client";
import { useDevice } from "@/lib/device-context";
import { logWebDiag } from "@/lib/diag-log";
import { onLiveEvent } from "@/lib/live-events";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { Icon, ToolGlyph } from "@/components/aurora/Icon";
import { Glass, TopBar, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { timeAgo } from "@/lib/constants";

interface ProjectItem {
  id: string;
  slug: string;
  title: string;
  tool_id: string;
  source_path: string;
  document_count: number;
  created_at: string;
  updated_at: string | null;
}

const TOOL_NAMES: Record<string, string> = {
  claude_code: "Claude Code", codex: "Codex", antigravity: "Antigravity", workbuddy: "WorkBuddy",
  openclaw: "OpenClaw", obsidian: "Obsidian", cursor: "Cursor", gemini: "Gemini CLI",
  opencode: "OpenCode", kiro: "Kiro", copilot: "Copilot CLI", windsurf: "Windsurf", vscode: "VS Code", hermes: "Hermes",
  alma: "Alma", workspace: "本地项目",
};

/** Directories made by tools, not projects a person works on: executor clones, WorkBuddy's dated task folders, scratch repos. */
function isScratch(p: ProjectItem): boolean {
  const path = (p.source_path || "").replace(/\\/g, "/");
  return (
    /\/\.memento\/workspaces\//.test(path) ||
    /^memento-workspaces-/.test(p.title) ||
    /\/WorkBuddy\/\d{4}-\d{2}-\d{2}-/i.test(path) ||
    /^_repo\d*$/.test(p.title)
  );
}

/** The path as a person reads it: the home directory as ~. */
function shortPath(path: string): string {
  return (path || "")
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+/, "~");
}

export default function ProjectsPage() {
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [filterTool, setFilterTool] = useState("");
  const [filterDevice, setFilterDevice] = useState("");
  const { devices: contextDevices } = useDevice();
  const [fetchedDevices, setFetchedDevices] = useState<DeviceSummary[] | null>(null);
  const devices = fetchedDevices ?? contextDevices;
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [showScratch, setShowScratch] = useState(false);

  const fetchDevicesList = useCallback((preferFresh = false) => {
    const req = preferFresh ? api.getDevicesFresh() : api.getDevices();
    req
      .then((d) => setFetchedDevices(Array.isArray(d) ? d : []))
      .catch((err) => {
        logWebDiag("projects.fetch_devices_failed", err);
      });
  }, []);

  const projectsReqSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      projectsReqSeqRef.current += 1;
    };
  }, []);

  const fetchProjectsList = useCallback(() => {
    const seq = ++projectsReqSeqRef.current;
    api
      .listProjects(filterTool || undefined, filterDevice || undefined)
      .then((data) => {
        if (seq !== projectsReqSeqRef.current) return;
        setProjects(Array.isArray(data) ? (data as ProjectItem[]) : []);
      })
      .catch((err) => {
        if (seq !== projectsReqSeqRef.current) return;
        console.error(err);
      })
      .finally(() => {
        if (seq !== projectsReqSeqRef.current) return;
        setLoaded(true);
      });
  }, [filterTool, filterDevice]);

  useEffect(() => {
    if (contextDevices.length === 0) {
      fetchDevicesList(false);
    }
  }, [contextDevices.length, fetchDevicesList]);

  useEffect(() => {
    fetchProjectsList();
  }, [fetchProjectsList]);

  useEffect(() => {
    const offDisc = onLiveEvent("device_discovery", () => {
      fetchDevicesList(true);
      fetchProjectsList();
    });
    const offStatus = onLiveEvent("device_status", () => {
      fetchDevicesList(true);
      fetchProjectsList();
    });
    return () => {
      offDisc();
      offStatus();
    };
  }, [fetchDevicesList, fetchProjectsList]);

  useRouteShown(() => {
    fetchDevicesList(true);
    fetchProjectsList();
  });

  const scratchCount = useMemo(() => projects.filter(isScratch).length, [projects]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return projects
      .filter((p) => showScratch || !isScratch(p))
      .filter((p) => !q || p.title.toLowerCase().includes(q) || (p.source_path || "").toLowerCase().includes(q))
      // Most recently active first
      .sort((a, b) => new Date(b.updated_at || b.created_at).getTime() - new Date(a.updated_at || a.created_at).getTime());
  }, [projects, query, showScratch]);
  const byTool: Record<string, ProjectItem[]> = {};
  for (const p of shown) (byTool[p.tool_id] ??= []).push(p);

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar
        title={t.projectPage.title}
        subtitle={`${shown.length} ${t.projects}`}
        right={
          <div className="w-full sm:w-auto flex flex-col sm:flex-row sm:items-center gap-2">
            <label className="aurora-input w-full sm:w-[210px]" style={{ padding: "8px 14px" }}>
              <Icon name="search" size={14} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索项目名或路径" />
            </label>
            <div className="grid grid-cols-2 sm:flex gap-2 w-full sm:w-auto">
              <div className="aurora-input w-full sm:w-[160px]" style={{ padding: "8px 12px" }}>
                <Icon name="devices" size={14} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                <CustomSelect
                  value={filterDevice}
                  onChange={setFilterDevice}
                  options={[
                    { value: "", label: "全部设备" },
                    ...devices.map((d) => ({ value: d.device_id, label: d.name })),
                  ]}
                  variant="inline"
                  searchable={devices.length > 8}
                  maxWidthClass="flex-1 w-full max-w-none"
                  className="text-[13.5px]"
                  ariaLabel="按设备筛选"
                  menuTitle="按设备筛选"
                />
              </div>
              <div className="aurora-input w-full sm:w-[150px]" style={{ padding: "8px 12px" }}>
                <Icon name="grid" size={14} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                <CustomSelect
                  value={filterTool}
                  onChange={setFilterTool}
                  options={[
                    { value: "", label: t.all },
                    { value: "claude_code", label: "Claude Code" },
                    { value: "openclaw", label: "OpenClaw" },
                    { value: "codex", label: "Codex" },
                    { value: "antigravity", label: "Antigravity" },
                    { value: "workbuddy", label: "WorkBuddy" },
                    { value: "alma", label: "Alma" },
                    { value: "obsidian", label: "Obsidian" },
                    { value: "cursor", label: "Cursor" },
                    { value: "vscode", label: "VS Code" },
                    { value: "workspace", label: "本地项目" },
                  ]}
                  variant="inline"
                  searchable
                  maxWidthClass="flex-1 w-full max-w-none"
                  className="text-[13.5px]"
                  ariaLabel="按工具筛选"
                  menuTitle="按工具筛选"
                />
              </div>
            </div>
          </div>
        }
      />

      {scratchCount > 0 && (
        <div style={{ margin: "-6px 4px 14px", fontSize: 12, color: "var(--aurora-fg4)" }}>
          {showScratch ? "已显示" : "已隐藏"} {scratchCount} 个工具自动生成的临时目录（执行机工作区、WorkBuddy 任务目录等）·{" "}
          <button type="button" onClick={() => setShowScratch((v) => !v)} style={{ color: "var(--aurora-accent)", background: "none", border: 0, cursor: "pointer", padding: 0, fontSize: 12 }}>
            {showScratch ? "隐藏" : "显示"}
          </button>
        </div>
      )}

      {!loaded ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3" aria-busy="true">
          {Array.from({ length: 9 }, (_, i) => (
            <Skeleton key={i} height={96} style={{ borderRadius: "var(--aurora-radius-card)" }} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <Glass
          padding={40}
          className="memento-fade-in"
          style={{ textAlign: "center", borderRadius: "var(--aurora-radius-card)" }}
        >
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: 14,
              margin: "0 auto 14px",
              background: "var(--aurora-accent-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-accent) 26%, transparent)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--aurora-accent)",
            }}
          >
            <Icon name="folder" size={22} strokeWidth={2} />
          </div>
          <p style={{ color: "var(--aurora-fg3)", fontSize: 13, margin: 0 }}>{t.projectPage.noProjects}</p>
        </Glass>
      ) : (
        Object.entries(byTool).map(([toolId, toolProjects]) => (
          <div key={toolId} style={{ marginBottom: 24 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "8px 4px 12px" }}>
              <ToolGlyph id={toolId} size={26} />
              <SectionLabel style={{ margin: 0 }}>
                <span style={{ textTransform: "none" }}>{TOOL_NAMES[toolId] || toolId}</span> <span style={{ textTransform: "none", color: "var(--aurora-fg4)", fontWeight: 400 }}>{toolProjects.length}</span>
              </SectionLabel>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {toolProjects.map((p) => (
                <Glass
                  key={p.id}
                  hover
                  padding={16}
                  className="active:scale-[0.985]"
                  style={{ borderRadius: "var(--aurora-radius-card)" }}
                >
                  <Link href={`/projects/${p.id}`} style={{ textDecoration: "none" }}>
                    <div
                      style={{
                        fontSize: 14,
                        fontWeight: 600,
                        color: "var(--aurora-fg1)",
                        letterSpacing: "-0.01em",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {p.title}
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: "var(--aurora-fg4)",
                        fontFamily: "var(--font-mono)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        marginBottom: 12,
                      }}
                    >
                      {shortPath(p.source_path)}
                    </div>
                  </Link>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <span style={{ fontSize: 11.5, color: "var(--aurora-fg3)", fontVariantNumeric: "tabular-nums" }}>
                      {p.document_count} {t.files}
                      {(p.updated_at || p.created_at) && <> · {timeAgo(p.updated_at || p.created_at)}</>}
                    </span>
                    <Link
                      href={`/projects/${p.id}/timeline`}
                      style={{
                        fontSize: 11,
                        color: "var(--aurora-accent)",
                        fontWeight: 500,
                        letterSpacing: "-0.005em",
                        textDecoration: "none",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      <Icon name="target" size={12} />
                      {t.timeline.title}
                    </Link>
                  </div>
                </Glass>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
