"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { api } from "@/lib/api-client";
import { registerAskCacheCleanup } from "@/lib/ask/cache-reset";
import { fmt, useI18n } from "@/lib/i18n";
import { Btn, Glass } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import CognitiveCompass from "@/components/memory/CognitiveCompass";
import type { SkillItem } from "@/components/skills/SkillMatrix3D";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false }
);

const SkillMatrix3D = dynamic(
  () => import("@/components/skills/SkillMatrix3D"),
  { ssr: false }
);

interface CachedSkillsData {
  data: Obj | null;
  reviews: Obj;
}

let cachedSkillsData: CachedSkillsData | null = null;

/** Clear module-level skills cache on logout, account switch, or API base switch. */
export function clearSkillsClientCache(): void {
  cachedSkillsData = null;
}

registerAskCacheCleanup(clearSkillsClientCache);
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", clearSkillsClientCache);
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []) as Obj[];
const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const str = (v: unknown): string => (v == null ? "" : String(v));
const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

function time(iso: unknown): string {
  if (typeof iso !== "string") return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const mono: CSSProperties = { fontFamily: "var(--font-mono)" };
const field: CSSProperties = {
  width: "100%",
  fontSize: 13,
  padding: "8px 12px",
  borderRadius: 12,
  border: "1px solid var(--aurora-border-strong)",
  background: "var(--aurora-surface-solid)",
  color: "var(--aurora-fg1)",
};

function SkillEditor({
  skill,
  busy,
  onSave,
  onCancel,
}: {
  skill: Obj;
  busy: boolean;
  onSave: (edits: Obj, publish: boolean) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const s = t.skills;
  const [title, setTitle] = useState(str(skill.title));
  const [slug, setSlug] = useState(str(skill.slug));
  const [description, setDescription] = useState(str(skill.description));
  const [body, setBody] = useState(str(skill.body));
  const isDraft = skill.status === "draft";
  const edits = { title: title.trim(), slug: slug.trim(), description: description.trim(), body };
  const label = (text: string, hint?: string) => (
    <div style={{ fontSize: 12, color: "var(--aurora-fg3)", margin: "10px 0 4px" }}>
      {text}
      {hint && <span style={{ color: "var(--aurora-fg4)" }}> · {hint}</span>}
    </div>
  );
  return (
    <div className="mt-3 p-4 rounded-2xl bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] memento-fade-in">
      {label(s.fieldTitle)}
      <input value={title} onChange={(e) => setTitle(e.target.value)} style={field} />
      {label(s.fieldSlug, s.fieldSlugHint)}
      <input value={slug} onChange={(e) => setSlug(e.target.value)} style={{ ...field, ...mono }} />
      {label(s.fieldDescription, s.fieldDescriptionHint)}
      <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} style={{ ...field, resize: "vertical" }} />
      {label(s.fieldBody)}
      <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={12} style={{ ...field, ...mono, lineHeight: 1.55, resize: "vertical" }} />
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12, flexWrap: "wrap" }}>
        <Btn variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          {t.cancel}
        </Btn>
        {isDraft && (
          <Btn variant="glass" size="sm" onClick={() => onSave(edits, false)} disabled={busy}>
            {s.save}
          </Btn>
        )}
        <Btn size="sm" icon="rocket" onClick={() => onSave(edits, true)} disabled={busy || !edits.title || !edits.slug}>
          {isDraft ? s.saveAndPublish : s.saveNewVersion}
        </Btn>
      </div>
    </div>
  );
}

export default function SkillsPage() {
  const { t } = useI18n();
  const pathname = usePathname();
  const isRouteActive = pathname === "/skills";
  const s = t.skills;
  const [data, setData] = useState<Obj | null>(() => cachedSkillsData?.data ?? null);
  const [reviews, setReviews] = useState<Obj>(() => cachedSkillsData?.reviews ?? {});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [showUpdate, setShowUpdate] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  // Navigation tab for Right Wing
  const [activeTab, setActiveTab] = useState<"published" | "drafts" | "reviews" | "archived">("published");

  // 3D Skill Matrix Synergy State
  const [selectedSkillSlug, setSelectedSkillSlug] = useState<string | null>(null);
  const [pollingReview, setPollingReview] = useState(false);

  // Fullscreen Theater & Panel Collapse State (Default: True for 100% 3D Skill Matrix)
  const [isPanelCollapsed, setIsPanelCollapsed] = useState(true);
  const cockpitRef = useRef<HTMLDivElement>(null);

  const togglePhysicalFullscreen = () => {
    if (!document.fullscreenElement) {
      cockpitRef.current?.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  };

  const job = reviews.job ? obj(reviews.job) : null;
  const reviewRunning = job?.status === "running";

  const applySkillsSnapshot = useCallback((skills: Obj, rev: Obj) => {
    setData((prev) => {
      if (prev && JSON.stringify(prev) === JSON.stringify(skills)) {
        return prev;
      }
      return skills;
    });
    setReviews((prev) => {
      if (prev && JSON.stringify(prev) === JSON.stringify(rev)) {
        return prev;
      }
      return rev;
    });
    cachedSkillsData = {
      data: skills,
      reviews: rev,
    };
    setError(null);
    return obj(obj(rev).job).status === "running";
  }, []);

  const load = useCallback(async () => {
    try {
      const [skills, rev] = await Promise.all([api.getSkills(), api.getReviews().catch(() => ({}))]);
      return applySkillsSnapshot(skills, rev);
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg.includes("404") ? s.tooOld : msg);
      return false;
    }
  }, [applySkillsSnapshot, s]);

  const jobSummary = useCallback(
    (j: Obj) => {
      if (j.status === "error") return fmt(s.reviewError, { error: str(j.error) });
      const sessions = obj(obj(j.result).sessions);
      const reviewed = num(sessions.reviewed);
      if (reviewed === 0) return s.reviewNothing;
      return fmt(s.reviewDone, { n: reviewed, skills: count(sessions.skills_new), pitfalls: num(sessions.pitfalls_new), todos: num(sessions.todos_new) });
    },
    [s]
  );

  useVisibilityPoll(
    async (signal) => {
      const running = await load();
      if (signal.aborted) return;
      if (!running) {
        setPollingReview(false);
        const rev = await api.getReviews().catch(() => ({}) as Obj);
        if (!signal.aborted && obj(rev).job) setNotice(jobSummary(obj(obj(rev).job)));
      }
    },
    {
      intervalMs: 5000,
      enabled: pollingReview || reviewRunning,
      routePrefix: "/skills",
    },
  );

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getSkills(), api.getReviews().catch(() => ({}))])
      .then(([skills, rev]) => {
        if (cancelled) return;
        const running = applySkillsSnapshot(skills, rev);
        if (running) setPollingReview(true);
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = (e as Error).message;
        setError(msg.includes("404") ? s.tooOld : msg);
      });
    return () => {
      cancelled = true;
    };
  }, [applySkillsSnapshot, s]);

  const act = async (id: string, action: () => Promise<unknown>, done?: string) => {
    setBusy(id);
    setNotice(null);
    try {
      await action();
      if (done) setNotice(done);
      setEditing(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const reviewNow = async () => {
    setBusy("review");
    setNotice(null);
    try {
      await api.startReview();
      setNotice(s.reviewStarted);
      await load();
      setPollingReview(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const drafts = list(data?.drafts);
  const published = list(data?.published);
  const archived = list(data?.archived);
  const pendingUpdatesCount = useMemo(() => published.filter((p) => Boolean(p.pending_update)).length, [published]);
  const highFreqDraftsCount = useMemo(() => drafts.filter((d) => num(d.times_seen) >= 2).length, [drafts]);

  const batchPublish = async (body: { min_seen?: number; apply_updates?: boolean }, label: string) => {
    setBusy(`batch:${label}`);
    setNotice(null);
    setError(null);
    try {
      const res = await api.batchPublishSkills(body);
      const pubCount = Array.isArray(res.published) ? res.published.length : 0;
      const mergedCount = Array.isArray(res.merged) ? res.merged.length : 0;
      const parts: string[] = [];
      if (pubCount > 0) parts.push(`已发布 ${pubCount} 个技能`);
      if (mergedCount > 0) parts.push(`已合并 ${mergedCount} 个演进更新`);
      setNotice(parts.length ? parts.join("，") : "当前没有符合批量处理条件的技能");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const batchDismiss = async () => {
    setBusy("batch:dismiss");
    setNotice(null);
    setError(null);
    try {
      const res = await api.batchDismissSkills({ older_than_days: 30, max_seen: 1 });
      const n = Number(res.dismissed ?? 0);
      setNotice(n > 0 ? `已归档清理 ${n} 个超过 30 天的单次草稿` : "没有超过 30 天的低频草稿需要清理");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  // Map into SkillItem for 3D matrix
  const matrixSkills = useMemo<SkillItem[]>(() => {
    const pList: SkillItem[] = published.map((p) => ({
      id: str(p.id),
      slug: str(p.slug),
      title: str(p.title),
      description: str(p.description),
      status: "published",
      version: num(p.version) || 1,
      body: str(p.body),
      results: obj(p.results),
    }));
    const dList: SkillItem[] = drafts.map((d) => ({
      id: str(d.id),
      slug: str(d.slug),
      title: str(d.title),
      description: str(d.description),
      status: "draft",
      version: num(d.version) || 0,
      body: str(d.body),
      results: obj(d.results),
    }));
    return [...pList, ...dList];
  }, [published, drafts]);

  // Handle 3D skill selection
  const handleSelectSkillFrom3D = (skill: SkillItem | null) => {
    if (!skill) {
      setSelectedSkillSlug(null);
      return;
    }
    setSelectedSkillSlug(skill.slug || null);
    if (skill.status === "draft") {
      setActiveTab("drafts");
    } else {
      setActiveTab("published");
    }
    if (skill.id) {
      setExpanded((prev) => new Set(prev).add(skill.id!));
    }
  };

  const [copiedSkillSlug, setCopiedSkillSlug] = useState<string | null>(null);

  const selectedSkillObj = useMemo(() => {
    if (!selectedSkillSlug) return null;
    return matrixSkills.find((s) => s.slug === selectedSkillSlug) || null;
  }, [matrixSkills, selectedSkillSlug]);

  const activeRawSkill = useMemo(() => {
    if (!selectedSkillSlug) return null;
    return (
      published.find((p) => p.slug === selectedSkillSlug) ||
      drafts.find((d) => d.slug === selectedSkillSlug) ||
      null
    );
  }, [published, drafts, selectedSkillSlug]);

  const handleCopySkillBody = (text: string, slug: string) => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void Promise.resolve(navigator.clipboard.writeText(text))
      .then(() => {
        setCopiedSkillSlug(slug);
        setTimeout(() => setCopiedSkillSlug((cur) => (cur === slug ? null : cur)), 2000);
      })
      .catch(() => {
        setNotice("剪贴板不可用，请手动复制");
      });
  };

  const reviewList = list(reviews.reviews);
  const stats = obj(reviews.stats);
  const outcomes = obj(stats.outcomes);
  const outcomeLabels: Record<string, string> = {
    done: s.outcomeDone,
    partial: s.outcomePartial,
    failed: s.outcomeFailed,
    chat: s.outcomeChat,
    error: s.outcomeError,
    unknown: s.outcomeUnknown,
  };

  const renderSkillCard = (skill: Obj) => {
    const id = str(skill.id);
    const slug = str(skill.slug);
    const status = str(skill.status) || "draft";
    const disabled = busy !== null;
    const update = skill.pending_update ? obj(skill.pending_update) : null;
    const outcome = skill.outcome ? obj(skill.outcome) : null;
    const outcomeHits = num(outcome?.hits);
    const outcomeDone = num(outcome?.done);
    const outcomeMult = typeof outcome?.multiplier === "number" ? outcome.multiplier : 1;
    const evidence = list(skill.evidence);
    const isExpanded = expanded.has(id);
    const isSelectedIn3D = selectedSkillSlug === slug;

    return (
      <div
        key={id}
        onClick={() => setSelectedSkillSlug(slug)}
        className={`p-3.5 sm:p-4 rounded-2xl border transition-[background-color,border-color,box-shadow] duration-150 flex flex-col justify-between cursor-pointer overflow-hidden min-w-0 ${
          isSelectedIn3D
            ? "bg-[var(--aurora-surface-solid)] border-[var(--aurora-accent)] shadow-md ring-1 ring-[var(--aurora-accent)]/30"
            : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)]"
        }`}
      >
        <div className="min-w-0">
          {/* Card Header */}
          <div className="flex items-start justify-between gap-2.5 pb-2.5 mb-2.5 border-b border-[var(--aurora-border)] min-w-0">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <div className="w-7 h-7 rounded-xl flex items-center justify-center bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] shrink-0">
                <Icon name="zap" size={15} />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-xs sm:text-sm font-bold text-[var(--aurora-fg1)] truncate">
                  {str(skill.title)}
                </h3>
                <span className="text-[11px] font-mono text-[var(--aurora-fg4)] truncate block">
                  /{slug}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] font-semibold">
                {status === "published" ? `v${str(skill.version || "1.0")}` : "草稿"}
              </span>
              {isSelectedIn3D && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-accent)]/15 text-[var(--aurora-accent)] border border-[var(--aurora-accent)]/30">
                  3D 对焦
                </span>
              )}
            </div>
          </div>

          <p className="text-xs text-[var(--aurora-fg2)] leading-relaxed mb-3 break-words">
            {str(skill.description)}
          </p>

          {status === "published" && outcomeHits > 0 && (
            <div className="mb-3 flex items-center gap-1.5 flex-wrap text-[11px]">
              <span
                className="px-2 py-0.5 rounded-full font-mono border"
                style={{
                  background: outcomeMult >= 1 ? "var(--aurora-success-soft)" : "var(--aurora-warn-soft)",
                  borderColor:
                    outcomeMult >= 1
                      ? "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                      : "color-mix(in srgb, var(--aurora-warn) 28%, transparent)",
                  color: outcomeMult >= 1 ? "var(--aurora-success)" : "var(--aurora-warn)",
                }}
              >
                复用 {outcomeHits} 次 · 胜率 {Math.round((outcomeDone / outcomeHits) * 100)}% · 权重 ×{outcomeMult.toFixed(2)}
              </span>
            </div>
          )}

          {/* Update Notice */}
          {update && (
            <div className="mb-3 p-2.5 rounded-xl bg-[var(--aurora-warn-soft)] border border-[color-mix(in_srgb,var(--aurora-warn)_28%,transparent)] text-xs">
              <div className="font-semibold text-[var(--aurora-warn)] mb-1">发现新版技能演进建议：</div>
              <p className="text-[var(--aurora-fg3)]">{str(update.reason)}</p>
              {showUpdate === id && (
                <div className="mt-2 pt-2 border-t border-[var(--aurora-warn)]/25 prose max-w-none text-xs">
                  <MarkdownViewer content={str(update.body)} />
                </div>
              )}
              <div className="flex gap-1.5 justify-end mt-2">
                <Btn variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); act(id, () => api.skillAction(id, "update/discard")); }}>忽略</Btn>
                <Btn variant="glass" size="sm" onClick={(e) => { e.stopPropagation(); setShowUpdate(showUpdate === id ? null : id); }}>
                  {showUpdate === id ? "收起" : "对比变更"}
                </Btn>
                <Btn size="sm" onClick={(e) => { e.stopPropagation(); act(id, () => api.skillAction(id, "update/apply"), s.updateApplied); }}>应用更新</Btn>
              </div>
            </div>
          )}

          {/* Expanded Step Body */}
          {isExpanded && (
            <div className="mb-3 p-3 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)]">
              <div className="prose max-w-none text-xs leading-relaxed">
                <MarkdownViewer content={str(skill.body)} />
              </div>
              {evidence.length > 0 && (
                <div className="mt-2 pt-2 border-t border-[var(--aurora-border)] text-[10px] text-[var(--aurora-fg4)]">
                  提炼自最近真实操作会话：{str(evidence[evidence.length - 1]?.title || "日常编码实践")}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Card Footer Actions */}
        <div className="pt-2.5 border-t border-[var(--aurora-border)] flex items-center justify-between gap-2 flex-wrap" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => toggle(id)}
            className="text-xs text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium"
          >
            <Icon name={isExpanded ? "minus" : "plus"} size={11} />
            <span>{isExpanded ? "收起步骤指令" : "查看执行指令"}</span>
          </button>

          <div className="flex items-center gap-1.5">
            {status === "draft" && (
              <>
                <Btn variant="ghost" size="sm" disabled={disabled} onClick={() => act(id, () => api.skillAction(id, "dismiss"))}>
                  放弃
                </Btn>
                <Btn variant="glass" size="sm" icon="edit" disabled={disabled} onClick={() => setEditing(id)}>
                  编辑
                </Btn>
                <Btn size="sm" icon="rocket" disabled={disabled} onClick={() => act(id, () => api.publishSkill(id), s.publishedNotice)}>
                  发布
                </Btn>
              </>
            )}
            {status === "published" && (
              <>
                <Btn variant="ghost" size="sm" disabled={disabled} onClick={() => act(id, () => api.skillAction(id, "retire"), s.retiredNotice)}>
                  归档
                </Btn>
                <Btn variant="glass" size="sm" icon="edit" disabled={disabled} onClick={() => setEditing(id)}>
                  微调
                </Btn>
              </>
            )}
          </div>
        </div>

        {editing === id && (
          <div onClick={(e) => e.stopPropagation()}>
            <SkillEditor
              skill={skill}
              busy={disabled}
              onCancel={() => setEditing(null)}
              onSave={(edits, publish) =>
                publish && status === "draft"
                  ? act(id, () => api.publishSkill(id, edits), s.publishedNotice)
                  : act(id, () => api.editSkill(id, edits), status === "draft" ? s.saved : s.savedNewVersion)
              }
            />
          </div>
        )}
      </div>
    );
  };

  const filteredPublished = useMemo(() => {
    if (!searchQuery.trim()) return published;
    const q = searchQuery.toLowerCase().trim();
    return published.filter(
      (p) => str(p.title).toLowerCase().includes(q) || str(p.slug).toLowerCase().includes(q) || str(p.description).toLowerCase().includes(q)
    );
  }, [published, searchQuery]);

  const filteredDrafts = useMemo(() => {
    if (!searchQuery.trim()) return drafts;
    const q = searchQuery.toLowerCase().trim();
    return drafts.filter(
      (d) => str(d.title).toLowerCase().includes(q) || str(d.slug).toLowerCase().includes(q) || str(d.description).toLowerCase().includes(q)
    );
  }, [drafts, searchQuery]);

  return (
    <div className="memento-stage-shell h-[calc(100dvh-4.5rem)] sm:h-[calc(100dvh-6rem)] max-h-[calc(100dvh-4.5rem)] sm:max-h-[calc(100dvh-6rem)] flex flex-col gap-2 overflow-hidden">
      {/* ─────────────────────────────────────────────────────────────
          1. 统一顶栏 (Ultra-Refined Single-Row Cockpit Header)
          ───────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between gap-2 pb-1 border-b border-[var(--aurora-border)] shrink-0">
        <div className="hidden sm:flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-xl flex items-center justify-center bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] shadow-xs shrink-0">
            <Icon name="zap" size={16} />
          </div>
          <div className="flex items-center gap-1.5 min-w-0">
            <h1 className="text-xs sm:text-base font-bold text-[var(--aurora-fg1)] tracking-tight truncate">
              技能进化
            </h1>
            <span className="text-[11px] px-2 py-0.5 rounded-full font-medium bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] hidden md:flex items-center gap-1 font-mono shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)]" />
              已同步到 5 个工具
            </span>
          </div>
        </div>
        <div className="flex sm:hidden items-center gap-1.5 text-[11px] font-mono text-[var(--aurora-fg3)] min-w-0 truncate">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)] shrink-0" />
          <span className="truncate">{published.length} 活跃 · {drafts.length} 草稿</span>
        </div>

        {/* Action Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          <Btn
            variant="glass"
            size="sm"
            icon="refresh"
            disabled={reviewRunning || busy !== null}
            onClick={reviewNow}
          >
            {reviewRunning ? s.reviewing : "自动审查提炼技能"}
          </Btn>
        </div>
      </div>

      {/* ─────────────────────────────────────────────────────────────
          Cognitive Compass Compact Header Bar (36px Height)
          ───────────────────────────────────────────────────────────── */}
      <div className="shrink-0">
        <CognitiveCompass
          currentTab="skills"
          variant="compact"
          summaryStats={{
            skillsCount: published.length + drafts.length,
            syncedTargetsCount: 5,
          }}
        />
      </div>

      {error && (
        <Glass padding={8} radius={10} className="shrink-0" style={{ color: "var(--aurora-danger)", fontSize: 11 }}>
          {error}
        </Glass>
      )}
      {notice && (
        <Glass padding={8} radius={10} className="shrink-0" style={{ color: "var(--aurora-fg2)", fontSize: 11 }}>
          <div className="flex items-center justify-between">
            <span>{notice}</span>
            <button onClick={() => setNotice(null)} className="text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)]">
              <Icon name="close" size={10} />
            </button>
          </div>
        </Glass>
      )}

      {/* ─────────────────────────────────────────────────────────────
          2. 一屏全景双翼驾驶舱 (Unified Single-Screen Twin Cockpit)
          ───────────────────────────────────────────────────────────── */}
      <div ref={cockpitRef} className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-3 min-h-0 overflow-hidden relative">
        {/* ── 左翼: 3D 技能科技树与 5 端激光阵列主舞台 (支持 100% 满屏沉浸与分屏联动) ── */}
        <div className={`h-full flex flex-col min-h-0 relative rounded-3xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-surface)] shadow-xl transition-[width,border-color] duration-300 ${
          isPanelCollapsed ? "lg:col-span-12 w-full" : "lg:col-span-5"
        }`}>
          <SkillMatrix3D
            skills={matrixSkills}
            selectedSlug={selectedSkillSlug}
            onSelectSkill={handleSelectSkillFrom3D}
            isPanelCollapsed={isPanelCollapsed}
            onToggleCollapse={() => setIsPanelCollapsed(!isPanelCollapsed)}
            onToggleFullscreen={togglePhysicalFullscreen}
            isPaused={!isRouteActive}
            className="w-full h-full"
          />

          {/* 3D 场景内全息技能 SOP 详情视窗 (In-Scene Holographic Skill SOP Inspector) */}
          {selectedSkillObj && (
            <>
              {/* Mobile Backdrop to prevent gesture leakage */}
              <div
                onClick={() => handleSelectSkillFrom3D(null)}
                className="sm:hidden absolute inset-0 z-25 bg-black/50 memento-backdrop-scrim memento-fade-in"
              />
              <div
                onTouchStart={(e) => e.stopPropagation()}
                className="absolute z-30 max-sm:inset-x-2 max-sm:bottom-2 max-sm:max-h-[72dvh] sm:top-14 sm:right-3 sm:bottom-3 sm:w-[380px] xl:w-[440px] flex flex-col pointer-events-auto bg-[var(--aurora-surface-solid)]/96 backdrop-blur-xl border border-[var(--aurora-border-strong)] rounded-2xl shadow-2xl overflow-hidden memento-slide-in-right"
              >
                {/* Mobile Drag Handle */}
                <div className="w-10 h-1 rounded-full bg-[var(--aurora-border-strong)] mx-auto my-1.5 sm:hidden shrink-0" />

              {/* Top Title & Quick Actions */}
              <div className="p-3.5 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] flex items-start justify-between gap-2 shrink-0">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span
                      className={`text-[11px] font-mono px-2 py-0.5 rounded-full font-bold uppercase ${
                        selectedSkillObj.status === "published"
                          ? "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/30"
                          : "bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border border-[var(--aurora-warn)]/30"
                      }`}
                    >
                      {selectedSkillObj.status === "published" ? "生产运行中" : "演进草稿"}
                    </span>
                    <span className="text-[11px] font-mono text-[var(--aurora-fg3)] px-1.5 py-0.5 rounded bg-[var(--aurora-chip)]">
                      v{selectedSkillObj.version}
                    </span>
                    <span className="text-[11px] font-mono font-bold truncate max-w-full" style={{ color: "var(--aurora-warn)" }}>
                      /{selectedSkillObj.slug}
                    </span>
                  </div>
                  <h3 className="text-sm font-bold text-[var(--aurora-fg1)] truncate tracking-tight">
                    {selectedSkillObj.title || selectedSkillObj.slug}
                  </h3>
                  {selectedSkillObj.description && (
                    <p className="text-[11.5px] text-[var(--aurora-fg2)] line-clamp-2 leading-relaxed">
                      {selectedSkillObj.description}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleCopySkillBody(selectedSkillObj.body || "", selectedSkillObj.slug || "")}
                    className="px-2 py-1.5 min-h-[32px] rounded-xl bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] text-[var(--aurora-fg1)] transition-[background-color,color,transform] duration-150 active:scale-[0.98] text-xs flex items-center gap-1 cursor-pointer"
                    aria-label="复制 SOP 完整指令"
                  >
                    <Icon name="copy" size={13} />
                    <span className="text-[11px] font-mono">
                      {copiedSkillSlug === selectedSkillObj.slug ? "已复制" : "复制"}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedSkillSlug(null)}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] transition-colors cursor-pointer"
                    aria-label="关闭视窗"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              </div>

              {/* 5 端全息实时注入基座状态指示 */}
              <div className="px-3.5 py-2 bg-[var(--aurora-surface)] border-b border-[var(--aurora-border)] flex flex-wrap items-center justify-between gap-1.5 text-[11px] font-mono shrink-0">
                <span className="text-[var(--aurora-fg2)] flex items-center gap-1.5 shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)]" />
                  5 端热注入就绪
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {["Claude", "Cursor", "OpenCode", "VSCode", "Windsurf"].map((c) => (
                    <span key={c} className="px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] text-[11px] leading-none">
                      {c}
                    </span>
                  ))}
                </div>
              </div>

              {/* Scrollable SOP Markdown Instructions Content */}
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 space-y-3 custom-scrollbar text-xs leading-relaxed text-[var(--aurora-fg1)]" style={{ WebkitOverflowScrolling: "touch" }}>
                <div className="text-[11px] font-mono text-[var(--aurora-fg3)] flex items-center justify-between">
                  <span>标准作业程序 (SOP) 执行指令</span>
                  <span>{selectedSkillObj.body?.length || 0} 字符</span>
                </div>
                {selectedSkillObj.body ? (
                  <div className="p-3 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-[12px] text-[var(--aurora-fg1)] overflow-x-auto">
                    <MarkdownViewer content={selectedSkillObj.body} compactText />
                  </div>
                ) : (
                  <div className="text-[var(--aurora-fg4)] text-center py-6 text-xs font-mono">
                    该技能暂未定义正文指令
                  </div>
                )}

                {/* 演化复盘分析元数据 (若有) */}
                {selectedSkillObj.results && Object.keys(selectedSkillObj.results).length > 0 && (
                  <div className="p-2.5 rounded-xl bg-[var(--aurora-accent-soft)] border border-[var(--aurora-accent)]/25 text-[11px] space-y-1">
                    <div className="font-bold text-[var(--aurora-accent)] font-mono flex items-center gap-1">
                      <Icon name="sparkles" size={12} />
                      <span>自进化复盘元数据</span>
                    </div>
                    <pre className="text-[var(--aurora-fg2)] overflow-x-auto whitespace-pre-wrap font-mono">
                      {JSON.stringify(selectedSkillObj.results, null, 2)}
                    </pre>
                  </div>
                )}
              </div>

              {/* Bottom Quick Action Footer */}
              <div className="p-2.5 bg-[var(--aurora-surface-mute)] border-t border-[var(--aurora-border)] flex items-center justify-between gap-2 shrink-0">
                <div className="text-[11px] font-mono text-[var(--aurora-fg3)]">
                  点击 3D 外部空白可取消对焦
                </div>
                {activeRawSkill && (
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedSkillObj.status === "draft") {
                        setActiveTab("drafts");
                        setEditing(str(activeRawSkill.id));
                      } else {
                        setActiveTab("published");
                        setShowUpdate(str(activeRawSkill.id));
                      }
                      setIsPanelCollapsed(false);
                    }}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-[background-color,transform,box-shadow] duration-150 active:scale-[0.98] flex items-center gap-1 shadow-sm cursor-pointer"
                  >
                    <Icon name="edit" size={12} />
                    <span>在编辑台打开</span>
                  </button>
                )}
              </div>
            </div>
            </>
          )}

          {/* 3D 悬浮底部小指示器 (未选中时提示) */}
          {!selectedSkillObj && (
            <div className="absolute bottom-[52px] left-3 right-3 pointer-events-none text-center">
              <span className="inline-block max-w-full truncate align-bottom text-[11px] font-mono text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)]/85 backdrop-blur-md px-3 py-1 rounded-full border border-[var(--aurora-border)] pointer-events-auto shadow-md">
                <span className="sm:hidden">点击技能查看说明 · 双指缩放 · 单指旋转</span>
                <span className="hidden sm:inline">点击技能查看说明 · 滚轮缩放 · 左键拖动旋转</span>
              </span>
            </div>
          )}
        </div>

        {/* ── 右翼 (7 列 / 58%): 技能列表、演进草稿与审查动态 (移动端自适应全屏抽屉，桌面端双翼分屏) ── */}
        {!isPanelCollapsed && (
          <div className="max-lg:fixed max-lg:inset-0 max-lg:z-50 max-lg:rounded-none max-lg:border-none memento-fullscreen-panel lg:col-span-7 h-full flex flex-col min-h-0 bg-[var(--aurora-surface)] max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] rounded-3xl border border-[var(--aurora-border)] shadow-2xl overflow-hidden memento-sheet-up">
            {/* A. 顶部仪表盘概览与 Tab 导航区 (Sticky Header — compact on phones) */}
            <div className="px-3 py-2.5 sm:p-3 bg-[var(--aurora-thinking-header)] border-b border-[var(--aurora-border)] shrink-0 space-y-2">
              {/* Mobile Back Button to 3D */}
              <div className="flex items-center justify-between gap-2 lg:hidden pb-1.5 border-b border-[var(--aurora-border)]">
                <button
                  type="button"
                  onClick={() => setIsPanelCollapsed(true)}
                  className="px-2.5 py-1.5 min-h-[34px] rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-accent-soft)] text-xs font-semibold flex items-center gap-1.5 shrink-0 text-[var(--aurora-fg1)] border border-[var(--aurora-border)] cursor-pointer"
                >
                  <Icon name="arrow_left" size={14} />
                  <span>返回技能图谱</span>
                </button>
                <span className="text-[11px] font-mono text-[var(--aurora-fg3)] truncate tabular-nums">
                  {published.length} 活跃 · {drafts.length} 草稿
                </span>
              </div>
              {/* 三列高级 KPI 态势磁贴（桌面端常驻顶部，手机端放滚动区顶部避免吞掉半屏） */}
              <div className="hidden lg:grid lg:grid-cols-3 gap-2">
                {/* Tile 1: 活跃上线技能 */}
                <div className="p-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[11px] text-[var(--aurora-fg3)]">活跃上线技能</div>
                    <div className="text-xs font-bold text-[var(--aurora-success)] font-mono mt-0.5 tabular-nums">
                      {published.length} <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">个</span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-success-soft)] text-[var(--aurora-success)]">
                      Agent Skill
                    </span>
                  </div>
                </div>

                {/* Tile 2: 待审草稿与演进 */}
                <div className="p-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[11px] text-[var(--aurora-fg3)]">待审草稿与演进</div>
                    <div className="text-xs font-bold text-[var(--aurora-warn)] font-mono mt-0.5 tabular-nums">
                      {drafts.length} <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">个</span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)]">
                      会话挖掘
                    </span>
                  </div>
                </div>

                {/* Tile 3: 5 端受护运行时 */}
                <div className="p-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[11px] text-[var(--aurora-fg3)]">已同步的工具</div>
                    <div className="text-xs font-bold text-[var(--aurora-accent)] font-mono mt-0.5 tabular-nums">
                      5 <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">端在线</span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                      全部激活
                    </span>
                  </div>
                </div>
              </div>

              {/* Navigation Tabs Bar */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5 min-w-0 flex-1">
                    {([
                      { id: "published", icon: "zap" as const, label: `活跃技能 (${published.length})` },
                      { id: "drafts", icon: "edit" as const, label: `演进草稿 (${drafts.length})` },
                      { id: "reviews", icon: "refresh" as const, label: `审查动态${reviewRunning ? " · 进行中" : ""}` },
                      { id: "archived", icon: "box" as const, label: `历史归档 (${archived.length})` },
                    ] as const).map((tb) => (
                      <button
                        key={tb.id}
                        type="button"
                        onClick={() => setActiveTab(tb.id)}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-[background-color,border-color,color] duration-150 border flex items-center gap-1.5 cursor-pointer shrink-0 ${
                          activeTab === tb.id
                            ? "bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border-[var(--aurora-accent)]/30 font-semibold"
                            : "border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                        }`}
                      >
                        <Icon name={tb.icon} size={12.5} />
                        <span>{tb.label}</span>
                      </button>
                    ))}
                  </div>

                  {/* 收起面板让 3D 铺满全屏按钮 */}
                  <button
                    type="button"
                    onClick={() => setIsPanelCollapsed(true)}
                    className="hidden lg:inline-flex items-center justify-center h-8 w-8 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors shadow-2xs shrink-0 cursor-pointer"
                    aria-label="收起右侧面板"
                  >
                    <Icon name="sidebar" size={14} />
                  </button>
                </div>

                {/* Search input only on filterable tabs, 16px on mobile to prevent iOS zoom */}
                {(activeTab === "published" || activeTab === "drafts") && (
                  <div className="relative w-full sm:w-64">
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="过滤技能..."
                      className="w-full pl-7 pr-8 py-1.5 text-[16px] sm:text-xs rounded-lg bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)]"
                    />
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--aurora-fg4)] pointer-events-none">
                      <Icon name="search" size={13} />
                    </span>
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery("")}
                        aria-label="清除搜索"
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] cursor-pointer"
                      >
                        <Icon name="close" size={12} />
                      </button>
                    )}
                  </div>
                )}
              </div>
          </div>

          {/* B. 内容滚动主视口 (Smooth Inner Scroll Container with full iOS tabbar clearance) */}
          <div
            className="flex-1 overflow-y-auto overscroll-contain px-3 pt-3 pb-4 max-lg:pb-[calc(var(--memento-tabbar-inset,0px)+env(safe-area-inset-bottom,0px)+28px)] sm:p-3.5 space-y-3 min-h-0 scrollbar-thin"
            style={{ WebkitOverflowScrolling: "touch" }}
          >
            {/* Mobile compact single-row 3-column KPI strip inside scroll flow */}
            <div className="grid grid-cols-3 gap-1.5 lg:hidden">
              <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                <div className="text-sm font-bold text-[var(--aurora-success)] font-mono tabular-nums leading-tight">{published.length}</div>
                <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">活跃技能</div>
              </div>
              <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                <div className="text-sm font-bold text-[var(--aurora-warn)] font-mono tabular-nums leading-tight">{drafts.length}</div>
                <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">演进草稿</div>
              </div>
              <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                <div className="text-sm font-bold text-[var(--aurora-accent)] font-mono tabular-nums leading-tight">5 端</div>
                <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">在线同步</div>
              </div>
            </div>
            {/* ── TAB 1: 活跃上线技能 (Published) ── */}
            {activeTab === "published" && (
              <div className="space-y-2.5 memento-fade-in">
                {pendingUpdatesCount > 0 && (
                  <div className="p-2.5 rounded-xl bg-[var(--aurora-warn-soft)] border border-[color-mix(in_srgb,var(--aurora-warn)_28%,transparent)] flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs text-[var(--aurora-warn)] font-medium">
                      有 {pendingUpdatesCount} 个已发布技能收到复盘演进建议
                    </span>
                    <Btn
                      size="sm"
                      icon="check"
                      disabled={busy !== null}
                      onClick={() => batchPublish({ apply_updates: true }, "merge")}
                    >
                      {busy === "batch:merge" ? "合并中..." : `一键合并全部更新 (${pendingUpdatesCount})`}
                    </Btn>
                  </div>
                )}
                {filteredPublished.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] bg-[var(--aurora-surface-solid)] rounded-2xl border border-[var(--aurora-border)]">
                    {searchQuery ? "未找到匹配的上线技能" : "暂无已发布技能，可在「演进草稿」中发布或通过日常编码自动提炼"}
                  </div>
                ) : (
                  filteredPublished.map(renderSkillCard)
                )}
              </div>
            )}

            {/* ── TAB 2: 演进建议与草稿 (Drafts) ── */}
            {activeTab === "drafts" && (
              <div className="space-y-2.5 memento-fade-in">
                {drafts.length > 0 && (
                  <div className="p-2.5 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] text-[var(--aurora-fg3)]">
                      共 {drafts.length} 个草稿{highFreqDraftsCount > 0 ? `，其中 ${highFreqDraftsCount} 个已多次出现` : ""}（出现 ≥5 次将自动晋升发布）
                    </span>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {highFreqDraftsCount > 0 && (
                        <Btn
                          size="sm"
                          icon="rocket"
                          disabled={busy !== null}
                          onClick={() => batchPublish({ min_seen: 2 }, "drafts")}
                        >
                          {busy === "batch:drafts" ? "发布中..." : `一键发布高频 (${highFreqDraftsCount})`}
                        </Btn>
                      )}
                      <Btn
                        variant="ghost"
                        size="sm"
                        disabled={busy !== null}
                        onClick={batchDismiss}
                      >
                        {busy === "batch:dismiss" ? "清理中..." : "清理 30 天单次草稿"}
                      </Btn>
                    </div>
                  </div>
                )}
                {filteredDrafts.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] bg-[var(--aurora-surface-solid)] rounded-2xl border border-[var(--aurora-border)]">
                    {searchQuery ? "未找到匹配的草稿" : "当前无待审技能草稿，系统将在会话复盘中持续挖掘高价值操作"}
                  </div>
                ) : (
                  filteredDrafts.map(renderSkillCard)
                )}
              </div>
            )}

            {/* ── TAB 3: 审查动态 (Reviews) ── */}
            {activeTab === "reviews" && (
              <div className="space-y-3 memento-fade-in">
                {job && (
                  <div className="p-3.5 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between gap-2 flex-wrap">
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold text-[var(--aurora-fg1)] flex items-center gap-1.5">
                        {reviewRunning && (
                          <span className="w-2 h-2 rounded-full bg-[var(--aurora-accent)] animate-pulse" />
                        )}
                        <span>审查任务状态：{str(job.status)}</span>
                      </div>
                      <div className="text-[11px] text-[var(--aurora-fg3)] mt-0.5">
                        {jobSummary(job)}
                      </div>
                    </div>
                    <Btn
                      variant="glass"
                      size="sm"
                      icon="refresh"
                      disabled={reviewRunning || busy !== null}
                      onClick={reviewNow}
                    >
                      {reviewRunning ? s.reviewing : "重新审查"}
                    </Btn>
                  </div>
                )}

                {/* Outcome Stats Pills */}
                {Object.keys(outcomes).length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {Object.entries(outcomes).map(([outcome, cnt]) => (
                      <div
                        key={outcome}
                        className="p-2.5 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-xs flex items-center justify-between"
                      >
                        <span className="text-[var(--aurora-fg3)]">
                          {outcomeLabels[outcome] || outcome}
                        </span>
                        <span className="font-mono font-bold text-[var(--aurora-fg1)]">
                          {num(cnt)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Review Sessions List */}
                <div className="space-y-2">
                  <div className="text-xs font-bold text-[var(--aurora-fg2)]">
                    会话复盘审查记录 ({reviewList.length})
                  </div>
                  {reviewList.length === 0 ? (
                    <div className="p-6 text-center text-xs text-[var(--aurora-fg4)] bg-[var(--aurora-surface-solid)] rounded-2xl border border-[var(--aurora-border)]">
                      暂无审查审计记录
                    </div>
                  ) : (
                    reviewList.map((r, i) => (
                      <div
                        key={i}
                        className="p-3 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-xs space-y-1"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-[var(--aurora-fg1)]">
                            {str(r.session_title || r.title || `会话审计 #${i + 1}`)}
                          </span>
                          <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                            {time(r.created_at || r.reviewed_at)}
                          </span>
                        </div>
                        {Boolean(r.notes) && (
                          <p className="text-[11px] text-[var(--aurora-fg3)] leading-relaxed">
                            {str(r.notes)}
                          </p>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* ── TAB 4: 历史归档 (Archived) ── */}
            {activeTab === "archived" && (
              <div className="space-y-2.5 memento-fade-in">
                {archived.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] bg-[var(--aurora-surface-solid)] rounded-2xl border border-[var(--aurora-border)]">
                    暂无已归档技能
                  </div>
                ) : (
                  archived.map(renderSkillCard)
                )}
              </div>
            )}
          </div>
        </div>
      )}

        {/* 当处于全屏铺满模式时，桌面端右侧边缘浮动的展开技能中枢悬浮岛（手机端用 3D 顶栏「技能库」按钮，不遮挡 3D 画面） */}
        {isPanelCollapsed && (
          <button
            type="button"
            onClick={() => setIsPanelCollapsed(false)}
            className="hidden lg:flex absolute right-4 top-1/2 -translate-y-1/2 z-30 px-3.5 py-2 rounded-2xl bg-[var(--aurora-surface-solid)]/95 hover:bg-[var(--aurora-surface-solid)] backdrop-blur-xl border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] shadow-xl transition-[background-color,border-color,transform,box-shadow] duration-200 items-center gap-2 group text-xs font-mono memento-slide-in-right hover:scale-105 active:scale-95 cursor-pointer"
            aria-label="展开右侧技能与 SOP 中枢"
          >
            <Icon name="chevron_left" size={14} className="text-[var(--aurora-warn)] group-hover:-translate-x-0.5 transition-transform" />
            <span className="font-semibold tracking-wide">展开控制台</span>
          </button>
        )}
      </div>
    </div>
  );
}
