"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { SearchResult, getApiBase, authFetch } from "@/lib/api-client";
import { useI18n, fmt } from "@/lib/i18n";
import { useDevice } from "@/lib/device-context";
import { Icon, ToolGlyph } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, GhostInput, TopBar, Skeleton } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";

/** Escape regex metacharacters before building a highlight pattern.
 *  Without this, searching "c++" or "foo(" throws inside the RegExp
 *  constructor and takes the whole result list down with it. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 清洗搜索摘要中的原始 Markdown 标记符号，避免在卡片摘要里直接露出 ** / ### / ``` 等原文 */
function stripMarkdownSnippet(raw: string): string {
  return raw
    .replace(/```[\w-]*\n?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "· ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function SearchPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialQ = searchParams.get("q") ?? "";

  // /search is folded into /ask — redirect seamlessly
  useEffect(() => {
    if (initialQ.trim()) {
      router.replace(`/ask?q=${encodeURIComponent(initialQ.trim())}`);
    } else {
      router.replace("/ask");
    }
  }, [initialQ, router]);

  const [query, setQuery] = useState(initialQ);
  const [toolFilter, setToolFilter] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const { t } = useI18n();
  const { selectedDeviceId } = useDevice();

  const runSearch = useCallback(
    async (q: string, tool: string) => {
      if (!q.trim()) return;
      setLoading(true);
      try {
        const params = new URLSearchParams({ q, offset: "0", limit: "20" });
        if (tool) params.set("tool", tool);
        if (selectedDeviceId) params.set("device_id", selectedDeviceId);
        const res = await authFetch(`${getApiBase()}/api/search?${params}`);
        setResult(await res.json());
      } catch (err) {
        console.error(err);
      } finally {
        setLoading(false);
      }
    },
    [selectedDeviceId]
  );

  // Deep link: /search?q=... — the command palette's "view all results" lands
  // here, so run the query on arrival instead of showing an empty form.
  useEffect(() => {
    const q = initialQ.trim();
    if (!q) return;
    let cancelled = false;
    const params = new URLSearchParams({ q, offset: "0", limit: "20" });
    if (selectedDeviceId) params.set("device_id", selectedDeviceId);
    authFetch(`${getApiBase()}/api/search?${params}`)
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled) setResult(data);
      })
      .catch((err) => {
        if (!cancelled) console.error(err);
      });
    return () => {
      cancelled = true;
    };
  }, [initialQ, selectedDeviceId]);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    runSearch(query, toolFilter);
  };

  return (
    <div className="max-w-5xl mx-auto">
      <TopBar
        title={t.searchPage.title}
        subtitle={result ? fmt(t.searchPage.results, { total: result.total, query: result.query }) : "Search conversations, memory, plans, notes"}
      />

      <form onSubmit={handleSearch} className="flex flex-col sm:flex-row gap-2.5 mb-5">
        <GhostInput
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.searchPage.placeholder}
          icon="search"
          wrapClassName="w-full sm:flex-1"
        />
        <div className="flex items-center gap-2.5 w-full sm:w-auto">
          <div className="aurora-input flex-1 sm:w-[160px]">
            <Icon name="grid" size={15} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
            <CustomSelect
              value={toolFilter}
              onChange={setToolFilter}
              options={[
                { value: "", label: t.searchPage.allTools },
                { value: "claude_code", label: "Claude Code" },
                { value: "openclaw", label: "OpenClaw" },
                { value: "codex", label: "Codex" },
                { value: "antigravity", label: "Antigravity" },
                { value: "workbuddy", label: "WorkBuddy" },
                { value: "obsidian", label: "Obsidian" },
                { value: "cursor", label: "Cursor" },
              ]}
              variant="inline"
              maxWidthClass="flex-1 w-full max-w-none"
              className="text-[14px]"
              ariaLabel="按工具筛选"
              menuTitle="按工具筛选"
            />
          </div>
          <Btn type="submit" disabled={loading} icon={loading ? undefined : "search"}>
            {loading ? "…" : t.search}
          </Btn>
        </div>
      </form>

      {loading && !result && (
        <div className="space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Glass key={i} padding={18} radius={18} className="space-y-2.5">
              <div className="flex items-center gap-2">
                <Skeleton width={26} height={26} radius={8} />
                <Skeleton width={72} height={20} radius={999} />
                <Skeleton width={160} height={12} />
              </div>
              <Skeleton width="58%" height={16} />
              <Skeleton width="100%" height={36} />
            </Glass>
          ))}
        </div>
      )}

      {result && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {/* Say which engine actually answered — a silent keyword fallback
              when the embedding server is down otherwise looks like bad
              semantic recall. */}
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
            {result.semantic_used ? (
              <>
                <Icon name="sparkles" size={12} style={{ color: "var(--aurora-accent)" }} />
                <span style={{ color: "var(--aurora-accent)" }}>{t.searchPage.semanticOn}</span>
              </>
            ) : (
              <span style={{ color: "var(--aurora-fg4)" }}>
                {t.searchPage.semanticOff}
              </span>
            )}
          </div>

          {result.results.map((r) => (
            <Link key={r.id} href={`/documents/${r.id}`} style={{ textDecoration: "none" }}>
              <Glass hover padding={18} radius={18}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8, flexWrap: "wrap" }}>
                  <ToolGlyph id={r.tool_id} size={26} />
                  <Chip>{r.category}</Chip>
                  {r.matched_semantically && (
                    <Chip tone="accent" icon="sparkles">
                      {t.searchPage.matchedSemantically}
                    </Chip>
                  )}
                  <span
                    style={{
                      fontSize: 11,
                      color: "var(--aurora-fg4)",
                      fontFamily: "var(--font-mono)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      maxWidth: 320,
                    }}
                  >
                    {r.relative_path}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 15,
                    fontWeight: 500,
                    color: "var(--aurora-fg1)",
                    marginBottom: 6,
                    letterSpacing: "-0.01em",
                  }}
                >
                  {r.title || r.relative_path}
                </div>
                {r.snippet && (() => {
                  const cleanSnippet = stripMarkdownSnippet(r.snippet);
                  return (
                  <div
                    style={{
                      fontSize: 13,
                      color: "var(--aurora-fg3)",
                      lineHeight: 1.55,
                      letterSpacing: "-0.005em",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      maxHeight: 80,
                      overflow: "hidden",
                    }}
                  >
                    {result.query
                      ? cleanSnippet.split(new RegExp(`(${escapeRegExp(result.query)})`, "i")).map((p, j) =>
                          p.toLowerCase() === result.query.toLowerCase() ? (
                            <mark
                              key={j}
                              style={{
                                background: "var(--aurora-accent-soft)",
                                color: "var(--aurora-accent)",
                                padding: "0 4px",
                                borderRadius: 4,
                                fontWeight: 500,
                              }}
                            >
                              {p}
                            </mark>
                          ) : (
                            <span key={j}>{p}</span>
                          )
                        )
                      : cleanSnippet}
                  </div>
                  );
                })()}
              </Glass>
            </Link>
          ))}
          {result.results.length === 0 && (
            <Glass padding={36} radius={20} style={{ textAlign: "center" }}>
              <p style={{ color: "var(--aurora-fg4)", fontSize: 13 }}>{t.searchPage.noResults}</p>
            </Glass>
          )}
        </div>
      )}
    </div>
  );
}

// useSearchParams forces client-side rendering up to the nearest Suspense
// boundary; without one, a production build of this static route fails with
// "Missing Suspense boundary with useSearchParams" (it works fine in dev,
// so the error only shows up at build time).
export default function SearchPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-5xl mx-auto py-4 space-y-4">
          <Skeleton width={160} height={24} />
          <Skeleton width="100%" height={42} radius={12} />
          <Skeleton width="100%" height={120} radius={18} />
        </div>
      }
    >
      <SearchPageInner />
    </Suspense>
  );
}
