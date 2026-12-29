"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  dismissAttentionItem,
  getAttentionFeed,
  restoreAttentionItem,
  type AttentionItem,
  type AttentionSeverity,
} from "@/lib/api/attention";
import { useI18n } from "@/lib/i18n";
import { useNow } from "@/lib/use-now";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { Btn, Chip, Glass, Skeleton } from "@/components/aurora/primitives";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { InlineMarkdown } from "@/components/ui/InlineMarkdown";

type FilterCategory = "all" | "waiting_input" | "interrupted_task" | "pr_attention" | "plan_attention";

const CATEGORY_ORDER: Exclude<FilterCategory, "all">[] = [
  "waiting_input",
  "interrupted_task",
  "pr_attention",
  "plan_attention",
];

function normalizeCategory(kind: string): Exclude<FilterCategory, "all"> | string {
  if (kind === "waiting_input") return "waiting_input";
  if (kind === "interrupted_task") return "interrupted_task";
  if (kind === "pr_attention" || kind.startsWith("pr_")) return "pr_attention";
  if (kind === "plan_attention" || kind.startsWith("plan")) return "plan_attention";
  return kind;
}

interface CategoryMeta {
  zh: string;
  en: string;
  icon: IconName;
  tone: "neutral" | "accent" | "success" | "warn" | "danger";
}

const CATEGORY_META: Record<string, CategoryMeta> = {
  waiting_input: { zh: "等我回复", en: "Waiting Reply", icon: "message", tone: "warn" },
  interrupted_task: { zh: "异常中断", en: "Interrupted", icon: "alert_circle", tone: "danger" },
  pr_attention: { zh: "PR 动态", en: "PR Updates", icon: "code", tone: "accent" },
  plan_attention: { zh: "协作计划", en: "Plans", icon: "layers", tone: "accent" },
};

function getCategoryMeta(kind: string): CategoryMeta {
  const normalized = normalizeCategory(kind);
  return CATEGORY_META[normalized] ?? { zh: kind, en: kind, icon: "info", tone: "neutral" };
}

function formatRelativeTime(iso: string | null | undefined, nowMs: number, isZh: boolean): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return isZh ? "刚刚" : "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr} 小时前` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return isZh ? `${diffDay} 天前` : `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString(isZh ? "zh-CN" : "en-US", { month: "short", day: "numeric" });
}

function SeverityDot({ severity }: { severity: AttentionSeverity }) {
  const color =
    severity === "urgent"
      ? "var(--aurora-danger)"
      : severity === "warn"
        ? "var(--aurora-warn)"
        : "var(--aurora-info)";
  const halo =
    severity === "urgent"
      ? "var(--aurora-danger-soft)"
      : severity === "warn"
        ? "var(--aurora-warn-soft)"
        : "var(--aurora-info-soft)";

  return (
    <span
      aria-hidden="true"
      data-severity={severity}
      className={severity === "urgent" ? "inline-block h-2 w-2 rounded-full shrink-0 animate-pulse" : "inline-block h-2 w-2 rounded-full shrink-0"}
      style={{
        background: color,
        boxShadow: `0 0 0 3px ${halo}`,
      }}
    />
  );
}

function primaryActionLabel(item: AttentionItem, isZh: boolean): string {
  if (item.action_label?.trim()) return item.action_label.trim();
  const cat = normalizeCategory(item.kind);
  if (cat === "interrupted_task") return isZh ? "查看原对话" : "Open Chat";
  if (item.href?.startsWith("/ask") && cat === "waiting_input") return isZh ? "去处理" : "Respond";
  if (item.href?.startsWith("/ask")) return isZh ? "查看原对话" : "Open Chat";
  return isZh ? "去处理" : "Handle";
}

function isExternalHref(href: string): boolean {
  return /^https?:\/\//i.test(href);
}

export default function AttentionPanel() {
  const { locale } = useI18n();
  const isZh = locale.startsWith("zh");
  const nowMs = useNow(60_000);

  const [items, setItems] = useState<AttentionItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeCategory, setActiveCategory] = useState<FilterCategory | string>("all");
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);
  const [lastDismissed, setLastDismissed] = useState<AttentionItem | null>(null);
  const [restoring, setRestoring] = useState(false);

  const fetchFeed = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const data = await getAttentionFeed();
      const list = Array.isArray(data)
        ? (data as unknown as AttentionItem[])
        : Array.isArray(data?.items)
          ? data.items
          : [];
      setItems(list);
      setError(null);
      if (isManual) setLastDismissed(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("404")) {
        setItems([]);
        setError(null);
      } else {
        setError(isZh ? `加载待处理事项失败：${msg}` : `Failed to load attention items: ${msg}`);
      }
    } finally {
      setLoaded(true);
      if (isManual) setRefreshing(false);
    }
  }, [isZh]);

  useEffect(() => {
    let alive = true;
    getAttentionFeed()
      .then((data) => {
        if (!alive) return;
        const list = Array.isArray(data)
          ? (data as unknown as AttentionItem[])
          : Array.isArray(data?.items)
            ? data.items
            : [];
        setItems(list);
        setError(null);
      })
      .catch((e) => {
        if (!alive) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("404")) {
          setItems([]);
          setError(null);
        } else {
          setError(isZh ? `加载待处理事项失败：${msg}` : `Failed to load attention items: ${msg}`);
        }
      })
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [isZh]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      const cat = normalizeCategory(item.kind);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  const presentCategories = useMemo(() => {
    const known = CATEGORY_ORDER.filter((cat) => (categoryCounts.get(cat) ?? 0) > 0);
    const extras = [...categoryCounts.keys()].filter(
      (cat) => !CATEGORY_ORDER.includes(cat as Exclude<FilterCategory, "all">),
    );
    return [...known, ...extras];
  }, [categoryCounts]);

  const effectiveCategory =
    activeCategory === "all" || (categoryCounts.get(activeCategory) ?? 0) > 0 ? activeCategory : "all";

  const filteredItems = useMemo(() => {
    if (effectiveCategory === "all") return items;
    return items.filter((item) => normalizeCategory(item.kind) === effectiveCategory);
  }, [effectiveCategory, items]);

  const hasUrgent = useMemo(() => items.some((item) => item.severity === "urgent"), [items]);

  const handleDismiss = async (item: AttentionItem) => {
    triggerHapticFeedback(12);
    const previous = items;
    setDismissingKey(item.key);
    setError(null);
    setItems(previous.filter((x) => x.key !== item.key));
    try {
      await dismissAttentionItem(item.key);
      setLastDismissed(item);
      showInAppToast(isZh ? "已标记为已处理" : "Marked as handled", item.title);
    } catch (e) {
      setItems(previous);
      const msg = e instanceof Error ? e.message : String(e);
      setError(isZh ? `标记已处理失败：${msg}` : `Failed to dismiss item: ${msg}`);
      showInAppToast(isZh ? "操作失败" : "Action failed", msg);
    } finally {
      setDismissingKey(null);
    }
  };

  const handleRestore = async () => {
    if (!lastDismissed || restoring) return;
    const target = lastDismissed;
    setRestoring(true);
    try {
      await restoreAttentionItem(target.key);
      setLastDismissed(null);
      setItems((prev) => (prev.some((x) => x.key === target.key) ? prev : [target, ...prev]));
      showInAppToast(isZh ? "已撤销" : "Restored", target.title);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showInAppToast(isZh ? "撤销失败" : "Restore failed", msg);
    } finally {
      setRestoring(false);
    }
  };

  const badgeTone = hasUrgent ? "danger" : items.length > 0 ? "warn" : "success";

  return (
    <Glass padding="16px 18px" radius={20} className="min-w-0 overflow-hidden" style={{ marginBottom: 4 }}>
      <section data-testid="attention-panel" className="min-w-0">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <span
              className="inline-flex items-center justify-center h-7 w-7 rounded-lg shrink-0"
              style={{
                background: hasUrgent ? "var(--aurora-danger-soft)" : items.length > 0 ? "var(--aurora-warn-soft)" : "var(--aurora-accent-soft)",
                color: hasUrgent ? "var(--aurora-danger)" : items.length > 0 ? "var(--aurora-warn)" : "var(--aurora-accent)",
              }}
            >
              <Icon name={items.length > 0 ? "alert_circle" : "check_circle"} size={15} />
            </span>
            <h2
              className="m-0 text-[15px] font-semibold tracking-tight"
              style={{ color: "var(--aurora-fg1)" }}
            >
              {isZh ? "等我处理" : "Needs Attention"}
            </h2>
            <span data-testid="attention-count-badge" className="inline-flex">
              <Chip tone={badgeTone}>{items.length}</Chip>
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Btn
              variant="ghost"
              size="sm"
              disabled={refreshing}
              onClick={() => void fetchFeed(true)}
              aria-label={isZh ? "刷新待处理事项" : "Refresh attention items"}
              className="memento-touch-target"
            >
              <Icon name="refresh" size={13} className={refreshing ? "animate-spin" : undefined} />
              <span>{isZh ? "刷新" : "Refresh"}</span>
            </Btn>
          </div>
        </div>

        {presentCategories.length > 1 && (
          <div
            role="tablist"
            aria-label={isZh ? "按分类筛选待处理事项" : "Filter attention items by category"}
            className="flex items-center gap-1.5 flex-wrap mt-3"
            data-testid="attention-filter-chips"
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveCategory === "all"}
              onClick={() => setActiveCategory("all")}
              className="memento-touch-target inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium cursor-pointer transition-colors"
              style={{
                background: effectiveCategory === "all" ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                color: effectiveCategory === "all" ? "var(--aurora-accent)" : "var(--aurora-fg2)",
                border:
                  effectiveCategory === "all"
                    ? "1px solid var(--aurora-accent-border)"
                    : "1px solid var(--aurora-border)",
              }}
            >
              <span>{isZh ? "全部" : "All"}</span>
              <span className="tabular-nums opacity-80">{items.length}</span>
            </button>
            {presentCategories.map((cat) => {
              const meta = getCategoryMeta(cat);
              const count = categoryCounts.get(cat) ?? 0;
              const selected = effectiveCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveCategory(cat)}
                  className="memento-touch-target inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium cursor-pointer transition-colors"
                  style={{
                    background: selected ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                    color: selected ? "var(--aurora-accent)" : "var(--aurora-fg2)",
                    border: selected
                      ? "1px solid var(--aurora-accent-border)"
                      : "1px solid var(--aurora-border)",
                  }}
                >
                  <Icon name={meta.icon} size={11} />
                  <span>{isZh ? meta.zh : meta.en}</span>
                  <span className="tabular-nums opacity-80">{count}</span>
                </button>
              );
            })}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-3 rounded-xl px-3 py-2 text-[12.5px] break-words"
            style={{
              color: "var(--aurora-danger)",
              background: "var(--aurora-danger-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
              overflowWrap: "anywhere",
            }}
          >
            {error}
          </div>
        )}

        {lastDismissed && (
          <div
            className="mt-3 flex items-center justify-between gap-2 flex-wrap rounded-xl px-3 py-2 text-[12px]"
            style={{
              background: "var(--aurora-surface-mute)",
              border: "1px solid var(--aurora-border)",
              color: "var(--aurora-fg2)",
            }}
          >
            <span className="min-w-0 flex-1 truncate">
              {isZh ? `已处理「${lastDismissed.title}」` : `Dismissed "${lastDismissed.title}"`}
            </span>
            <button
              type="button"
              disabled={restoring}
              onClick={() => void handleRestore()}
              className="shrink-0 text-[12px] font-semibold cursor-pointer disabled:opacity-50"
              style={{ color: "var(--aurora-accent)", background: "none", border: 0, padding: "2px 4px" }}
            >
              {restoring ? (isZh ? "恢复中…" : "Restoring…") : isZh ? "撤销" : "Undo"}
            </button>
          </div>
        )}

        {!loaded && (
          <div className="mt-3 flex flex-col gap-2.5" data-testid="attention-skeleton">
            {[0, 1].map((idx) => (
              <div
                key={idx}
                className="rounded-2xl p-3.5 flex flex-col gap-2"
                style={{
                  background: "var(--aurora-surface-solid)",
                  border: "1px solid var(--aurora-border)",
                }}
              >
                <div className="flex items-center gap-2">
                  <Skeleton width={68} height={20} radius={999} />
                  <Skeleton width={88} height={14} />
                </div>
                <Skeleton width={`${62 + idx * 14}%`} height={16} />
                <Skeleton width={`${44 + idx * 18}%`} height={12} />
              </div>
            ))}
          </div>
        )}

        {loaded && items.length === 0 && !error && (
          <div
            data-testid="attention-empty"
            className="mt-3 rounded-2xl px-4 py-6 flex flex-col items-center justify-center text-center gap-2"
            style={{
              background: "var(--aurora-surface-mute)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <span
              className="inline-flex items-center justify-center h-9 w-9 rounded-full"
              style={{
                background: "var(--aurora-success-soft)",
                color: "var(--aurora-success)",
              }}
            >
              <Icon name="check_circle" size={18} />
            </span>
            <p className="m-0 text-[13px] font-medium" style={{ color: "var(--aurora-fg2)" }}>
              {isZh ? "暂无待你处理的事项，一切运行平稳" : "Nothing needs your attention right now — everything is running smoothly"}
            </p>
          </div>
        )}

        {loaded && filteredItems.length > 0 && (
          <div className="mt-3 flex flex-col gap-2.5 min-w-0" data-testid="attention-list">
            {filteredItems.map((item) => {
              const catMeta = getCategoryMeta(item.kind);
              const deviceLabel = (item.device_name || item.device_id || "").replace(/\.local\b/, "");
              const timestamp = item.occurred_at || item.updated_at || item.created_at || null;
              const relTime = formatRelativeTime(timestamp, nowMs, isZh);
              const href = item.href || "/ask";
              const actionText = primaryActionLabel(item, isZh);
              const external = isExternalHref(href);

              return (
                <article
                  key={item.key}
                  data-testid="attention-item"
                  data-attention-kind={item.kind}
                  data-attention-key={item.key}
                  className="rounded-2xl p-3.5 sm:px-4 sm:py-3.5 flex flex-col sm:flex-row sm:items-center gap-3 min-w-0 transition-colors"
                  style={{
                    background: "var(--aurora-surface-solid)",
                    border:
                      item.severity === "urgent"
                        ? "1px solid color-mix(in srgb, var(--aurora-danger) 28%, var(--aurora-border))"
                        : "1px solid var(--aurora-border)",
                  }}
                >
                  <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                      <SeverityDot severity={item.severity} />
                      <Chip tone={catMeta.tone} icon={catMeta.icon}>
                        {isZh ? catMeta.zh : catMeta.en}
                      </Chip>
                      {deviceLabel && (
                        <span
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] max-w-full truncate"
                          style={{
                            background: "var(--aurora-chip)",
                            color: "var(--aurora-fg3)",
                            border: "1px solid var(--aurora-border)",
                          }}
                        >
                          <Icon name="devices" size={11} />
                          <span className="truncate">{deviceLabel}</span>
                        </span>
                      )}
                      {relTime && (
                        <time
                          suppressHydrationWarning
                          dateTime={timestamp ?? undefined}
                          className="text-[11.5px] tabular-nums"
                          style={{ color: "var(--aurora-fg4)" }}
                        >
                          {relTime}
                        </time>
                      )}
                    </div>

                    <div
                      className="text-[14px] font-semibold leading-snug min-w-0 break-words"
                      style={{ color: "var(--aurora-fg1)", overflowWrap: "anywhere" }}
                    >
                      <InlineMarkdown text={item.title} />
                    </div>

                    {item.summary && (
                      <div
                        className="text-[12.5px] leading-relaxed line-clamp-2 min-w-0 break-words"
                        style={{ color: "var(--aurora-fg2)", overflowWrap: "anywhere" }}
                      >
                        <InlineMarkdown text={item.summary} stripBlockSyntax />
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap shrink-0 pt-1 sm:pt-0">
                    {external ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        style={{ textDecoration: "none" }}
                        className="inline-flex"
                      >
                        <Btn size="sm" variant="primary" iconRight="external_link" className="memento-touch-target">
                          {actionText}
                        </Btn>
                      </a>
                    ) : (
                      <Link href={href} style={{ textDecoration: "none" }} className="inline-flex">
                        <Btn size="sm" variant="primary" iconRight="arrow_right" className="memento-touch-target">
                          {actionText}
                        </Btn>
                      </Link>
                    )}

                    <Btn
                      size="sm"
                      variant="glass"
                      icon="check"
                      disabled={dismissingKey === item.key}
                      onClick={() => void handleDismiss(item)}
                      className="memento-touch-target"
                    >
                      {dismissingKey === item.key
                        ? isZh
                          ? "处理中…"
                          : "Saving…"
                        : isZh
                          ? "已处理"
                          : "Done"}
                    </Btn>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </Glass>
  );
}
