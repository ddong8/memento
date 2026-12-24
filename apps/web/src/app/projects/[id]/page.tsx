"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";
import { getApiBase, authFetch } from "@/lib/api-client";
import { Icon, ToolGlyph, CategoryIcon } from "@/components/aurora/Icon";
import { Btn, Glass, TopBar, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { alertDialog } from "@/components/ui/ConfirmDialog";
import { BusinessBlueprintCard, type BusinessCheck } from "@/components/projects/BusinessBlueprintCard";
import { ExcludeProjectDialog } from "@/components/collector/ProjectExclusion";

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false },
);

const CATEGORY_PAGE_SIZE = 60;

interface ProjectDetail {
  id: string;
  slug: string;
  title: string;
  tool_id: string;
  source_path: string;
  visibility: string;
  codebase_blueprint?: string | null;
  business_blueprint?: string | null;
  business_check?: BusinessCheck | null;
  business_uncovered_rules?: string[];
  business_rules_total?: number;
  documents: { id: string; relative_path: string; category: string; title: string; file_size_bytes: number; synced_at: string }[];
}

export default function ProjectDetailPage() {
  const params = useParams();
  const projectId = params.id as string;
  return <ProjectDetailInner key={projectId} projectId={projectId} />;
}

function ProjectDetailInner({ projectId }: { projectId: string }) {
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [loadError, setLoadError] = useState<{ status?: number; message: string } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [visibleByCategory, setVisibleByCategory] = useState<Record<string, number>>({});
  const [blueprintExpanded, setBlueprintExpanded] = useState(false);
  const [excluding, setExcluding] = useState(false);
  const router = useRouter();
  const { t, locale } = useI18n();
  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";
  const isZh = locale === "zh-CN";

  useEffect(() => {
    const ctrl = new AbortController();
    authFetch(`${getApiBase()}/api/projects/${encodeURIComponent(projectId)}?include_content=true`, {
      signal: ctrl.signal,
    })
      .then(async (r) => {
        if (!r.ok) {
          const err = new Error(`HTTP ${r.status}`) as Error & { status?: number };
          err.status = r.status;
          throw err;
        }
        const raw = (await r.json()) as Partial<ProjectDetail> | null;
        if (!raw || typeof raw !== "object" || typeof raw.id !== "string") {
          throw new Error("Invalid project payload");
        }
        return {
          ...raw,
          documents: Array.isArray(raw.documents) ? raw.documents : [],
        } as ProjectDetail;
      })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setLoadError(null);
        setProject(data);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        const status = typeof (err as { status?: unknown })?.status === "number"
          ? (err as { status: number }).status
          : undefined;
        setLoadError({
          status,
          message: err instanceof Error ? err.message : String(err),
        });
      });
    return () => ctrl.abort();
  }, [projectId, reloadNonce]);

  const handleRetry = () => {
    setLoadError(null);
    setProject(null);
    setReloadNonce((n) => n + 1);
  };

  // Hit the server's per-project markdown export endpoint and trigger
  // a browser download. authFetch attaches the JWT; we read the body
  // as a Blob and click an off-DOM <a download> — same pattern the
  // account-level export uses on the Profile page.
  const handleExportMarkdown = async (pid: string, slug: string) => {
    try {
      const res = await authFetch(`${getApiBase()}/api/projects/${pid}/export.md`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `memento-context-${slug || "project"}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (e: unknown) {
      await alertDialog({
        title: t.projects_page.exportFailed,
        message: e instanceof Error ? e.message : String(e),
        tone: "danger",
      });
    }
  };

  if (loadError && !project) {
    const isNotFound = loadError.status === 404;
    return (
      <div className="max-w-6xl mx-auto py-10" role="alert">
        <Glass padding={28} radius={20} className="max-w-md mx-auto text-center space-y-3">
          <div
            className="w-11 h-11 rounded-2xl mx-auto flex items-center justify-center"
            style={{ background: "var(--aurora-danger-soft)", color: "var(--aurora-danger)" }}
          >
            <Icon name="alert" size={20} />
          </div>
          <div className="text-[15px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
            {isNotFound
              ? isZh
                ? "未找到该项目"
                : "Project not found"
              : isZh
                ? "项目详情加载失败"
                : "Unable to load project"}
          </div>
          <p className="text-[13px] leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
            {isNotFound
              ? isZh
                ? "该项目可能已被删除、归档或你无权访问。"
                : "This project may have been removed or is unavailable."
              : isZh
                ? `请检查网络连接或服务状态后重试。（${loadError.message}）`
                : `Please check your connection or server status and try again. (${loadError.message})`}
          </p>
          <div className="pt-1 flex items-center justify-center gap-2">
            <Link href="/projects" style={{ textDecoration: "none" }}>
              <Btn variant="ghost" size="sm">
                {t.projects}
              </Btn>
            </Link>
            <Btn size="sm" icon="refresh" onClick={handleRetry}>
              {isZh ? "重新加载" : "Retry"}
            </Btn>
          </div>
        </Glass>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="max-w-6xl mx-auto py-2 space-y-4">
        <Skeleton width={160} height={14} />
        <div className="flex items-center justify-between gap-3">
          <div className="space-y-2">
            <Skeleton width={240} height={26} />
            <Skeleton width={320} height={13} />
          </div>
          <div className="flex gap-2">
            <Skeleton width={80} height={32} radius={10} />
            <Skeleton width={80} height={32} radius={10} />
          </div>
        </div>
        <Skeleton width="100%" height={180} radius={18} />
        <Skeleton width="100%" height={220} radius={18} />
      </div>
    );
  }

  const documents = Array.isArray(project.documents) ? project.documents : [];
  const byCategory: Record<string, typeof documents> = {};
  for (const d of documents) (byCategory[d.category] ??= []).push(d);

  return (
    <div className="max-w-6xl mx-auto">
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--aurora-fg4)", marginBottom: 8 }}>
        <Link href="/projects" style={{ color: "var(--aurora-fg4)" }}>{t.projects}</Link>
        <Icon name="chevron_right" size={12} />
        <Link href={`/tools/${project.tool_id}`} style={{ color: "var(--aurora-fg4)", textTransform: "capitalize" }}>
          {project.tool_id.replace("_", " ")}
        </Link>
      </div>

      <TopBar
        keepMobileTitle
        title={
          <span className="inline-flex items-center gap-3 min-w-0 max-w-full">
            <ToolGlyph id={project.tool_id} size={34} />
            <span className="truncate">{project.title}</span>
          </span>
        }
        subtitle={<span className="block break-all min-w-0" style={{ fontFamily: "var(--font-mono)" }}>{project.source_path}</span>}
        right={
          <>
            <Btn
              variant="ghost"
              size="sm"
              icon="arrow_down"
              onClick={() => handleExportMarkdown(projectId, project.slug || project.title || "project")}
              aria-label={t.projects_page.exportMdHint}
            >
              {t.projects_page.exportMd}
            </Btn>
            <Link href={`/projects/${projectId}/conversations`} style={{ textDecoration: "none" }}>
              <Btn variant="glass" size="sm" icon="message">{t.conversations}</Btn>
            </Link>
            <Link href={`/projects/${projectId}/timeline`} style={{ textDecoration: "none" }}>
              <Btn size="sm" icon="target">{t.timeline.title}</Btn>
            </Link>
            <Btn variant="ghost" size="sm" icon="eye" onClick={() => setExcluding(true)} aria-label="测试用、临时的项目可以不采集">
              不再采集
            </Btn>
          </>
        }
      />
      <ExcludeProjectDialog
        name={project.title}
        open={excluding}
        onClose={() => setExcluding(false)}
        onDone={() => router.push("/profile?tab=collector")}
      />

      {project.codebase_blueprint && (
        <div style={{ marginBottom: 24 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", margin: "8px 4px 12px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <Icon name="sparkles" size={16} style={{ color: "var(--aurora-accent)" }} />
              <SectionLabel style={{ margin: 0 }}>
                {isZh ? "代码蓝图 (CODE_BLUEPRINT.md)" : "Code Blueprint (CODE_BLUEPRINT.md)"}
              </SectionLabel>
            </div>
            <Btn
              variant="ghost"
              size="sm"
              onClick={() => setBlueprintExpanded((v) => !v)}
            >
              {blueprintExpanded ? (isZh ? "收起蓝图" : "Collapse") : (isZh ? "展开完整蓝图" : "Expand Blueprint")}
            </Btn>
          </div>
          <Glass padding={18} radius={18}>
            <div
              style={{
                maxHeight: blueprintExpanded ? "none" : 320,
                overflow: blueprintExpanded ? "visible" : "hidden",
                position: "relative",
              }}
            >
              <MarkdownViewer content={project.codebase_blueprint} stripBoldMarkers={false} />
              {!blueprintExpanded && (
                <div
                  onClick={() => setBlueprintExpanded(true)}
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: 72,
                    background: "linear-gradient(to bottom, transparent, var(--aurora-surface-solid))",
                    display: "flex",
                    alignItems: "flex-end",
                    justifyContent: "center",
                    paddingBottom: 6,
                    cursor: "pointer",
                    fontSize: 12,
                    color: "var(--aurora-accent)",
                    fontWeight: 500,
                  }}
                >
                  {isZh ? "点击展开完整架构蓝图 ▾" : "Click to expand full blueprint ▾"}
                </div>
              )}
            </div>
          </Glass>
        </div>
      )}

      <BusinessBlueprintCard
        projectId={projectId}
        blueprint={project.business_blueprint}
        check={project.business_check}
        uncovered={project.business_uncovered_rules ?? []}
        rulesTotal={project.business_rules_total ?? 0}
        isZh={isZh}
      />

      {Object.entries(byCategory).map(([cat, docs]) => {
        const visibleLimit = visibleByCategory[cat] ?? CATEGORY_PAGE_SIZE;
        const visibleDocs = docs.slice(0, visibleLimit);
        const remaining = docs.length - visibleDocs.length;
        return (
          <div key={cat} style={{ marginBottom: 24 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "8px 4px 12px" }}>
              <CategoryIcon category={cat} size={16} />
              <SectionLabel style={{ margin: 0 }}>
                {(t.category as Record<string, string>)[cat] || cat}{" "}
                <span style={{ textTransform: "none", color: "var(--aurora-fg4)", fontWeight: 400 }}>({docs.length})</span>
              </SectionLabel>
            </div>
            <Glass padding={6} radius={18}>
              {visibleDocs.map((d) => {
                const href = cat === "conversation" ? `/conversations/${d.id}` : `/documents/${d.id}`;
                return (
                  <DocRow
                    key={d.id}
                    href={href}
                    category={cat}
                    title={d.title || d.relative_path.split("/").pop() || ""}
                    path={d.relative_path}
                    size={`${(d.file_size_bytes / 1024).toFixed(1)}KB`}
                    date={new Date(d.synced_at).toLocaleString(dateFmt, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                  />
                );
              })}
              {remaining > 0 && (
                <div style={{ textAlign: "center", padding: "10px 8px 6px", borderTop: "1px solid var(--aurora-border)" }}>
                  <Btn
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setVisibleByCategory((prev) => ({
                        ...prev,
                        [cat]: (prev[cat] ?? CATEGORY_PAGE_SIZE) + CATEGORY_PAGE_SIZE,
                      }))
                    }
                  >
                    {isZh
                      ? `加载更多（已显示 ${visibleDocs.length} / ${docs.length}）`
                      : `Load more (${visibleDocs.length} / ${docs.length})`}
                  </Btn>
                </div>
              )}
            </Glass>
          </div>
        );
      })}

      {documents.length === 0 && (
        <Glass padding={40} radius={20} style={{ textAlign: "center" }}>
          <p style={{ color: "var(--aurora-fg4)", fontSize: 13 }}>{t.noData}</p>
        </Glass>
      )}
    </div>
  );
}

function DocRow({
  href, category, title, path, size, date,
}: { href: string; category: string; title: string; path: string; size: string; date: string }) {
  return (
    <Link
      href={href}
      className="flex items-center gap-3 px-3 py-2.5 rounded-xl transition-colors duration-150 hover:bg-[var(--aurora-chip)]"
      style={{ textDecoration: "none" }}
    >
      <div
        style={{
          width: 32, height: 32, borderRadius: 10, flexShrink: 0,
          background: "var(--aurora-accent-soft)", color: "var(--aurora-accent)",
          display: "flex", alignItems: "center", justifyContent: "center",
        }}
      >
        <CategoryIcon category={category} size={14} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 500, color: "var(--aurora-fg1)", letterSpacing: "-0.01em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {title}
        </div>
        <div style={{ fontSize: 11, color: "var(--aurora-fg4)", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {path}
        </div>
      </div>
      <span style={{ fontSize: 11, color: "var(--aurora-fg4)", flexShrink: 0 }}>{size}</span>
      <span style={{ fontSize: 11, color: "var(--aurora-fg4)", flexShrink: 0 }}>{date}</span>
    </Link>
  );
}
