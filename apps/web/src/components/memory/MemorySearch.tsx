"use client";

import type { CSSProperties } from "react";
import { rememberPassage } from "@/lib/passage-anchor";
import { recordTiming } from "@/lib/workspace-timing";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { authFetch, getApiBase } from "@/lib/api-client";
import { Icon } from "@/components/aurora/Icon";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";

const OFFSCREEN_SEARCH_CARD_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 96px" };

type Entity = { id: string; name: string; type: string; entity_type?: string; summary?: string; content?: string };
type Passage = { id: string; title: string; snippet: string; synced_at?: string; tool_id: string; happened_at?: string };
type Matches = { results: Passage[]; semantic_used: boolean; rerank_used: boolean };
type Search = { query: string; started: number; ms: number; entities?: Entity[] | null; passages?: Matches | null };

async function fetchMatches(path: string, signal: AbortSignal) {
  const response = await authFetch(getApiBase() + path, { signal });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) throw new Error("Invalid search response");
  return response.json();
}

export default function MemorySearch({ onEntity }: { onEntity: (name: string) => void }) {
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<Search | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => {
    const current = request.current;
    request.current = null;
    current?.abort();
  }, []);
  const loading = search && (search.entities === undefined || search.passages === undefined);

  function submit() {
    const clean = query.trim();
    if (!clean || (loading && search.query === clean)) return;
    const previous = request.current;
    const controller = new AbortController();
    request.current = controller;
    previous?.abort();
    const started = performance.now();
    setSearch({ query: clean, started, ms: 0 });
    let pending = 2;
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    controller.signal.addEventListener("abort", () => {
      window.clearTimeout(timeout);
      if (request.current === controller) setSearch(prev => prev && prev.started === started ? { ...prev, ms: Math.round(performance.now() - started), entities: prev.entities ?? null, passages: prev.passages ?? null } : prev);
    }, { once: true });
    const update = (patch: Partial<Search>) => {
      if (--pending === 0) {
        window.clearTimeout(timeout);
        if (!controller.signal.aborted) recordTiming("memory.search", started);
      }
      const ms = Math.round(performance.now() - started);
      if (!controller.signal.aborted) setSearch(prev => prev && prev.started === started ? { ...prev, ...patch, ms } : prev);
    };
    const q = encodeURIComponent(clean);
    void fetchMatches("/api/memory/search?q=" + q, controller.signal)
      .then(data => update({ entities: Array.isArray(data) ? data : null }))
      .catch(() => update({ entities: null }));
    void fetchMatches("/api/memory/semantic?limit=5&max_tokens=2400&q=" + q, controller.signal)
      .then(data => update({ passages: Array.isArray(data?.results) ? data : null }))
      .catch(() => update({ passages: null }));
  }

  const card = "min-w-0 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] p-3 text-xs leading-relaxed [overflow-wrap:anywhere]";
  const label = "text-xs font-medium text-[var(--aurora-fg3)]";
  const passages = search?.passages;
  return (
    <section aria-label="认知检索" className="min-w-0 space-y-4 pb-4">
      <form className="flex items-center gap-2" onSubmit={e => { e.preventDefault(); submit(); }}>
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-3 text-[var(--aurora-fg3)] focus-within:border-[var(--aurora-accent)]">
          <Icon name="search" size={15} />
          <input type="search" aria-label="检索记忆与会话" maxLength={1000} value={query} placeholder="搜索记忆和历史会话"
            className="w-full min-w-0 bg-transparent py-2.5 text-base text-[var(--aurora-fg1)] outline-none sm:text-sm"
            onChange={event => setQuery(event.target.value)} />
        </label>
        <button type="submit" className="shrink-0 rounded-xl bg-[var(--aurora-send-bg)] px-4 py-2.5 text-sm font-medium text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors cursor-pointer disabled:opacity-50" disabled={!query.trim() || Boolean(loading && search.query === query.trim())}>检索</button>
      </form>
      <div role="status" className={label + " [overflow-wrap:anywhere]"}>
        {!search ? "输入项目名、问题或关键词，查看相关记忆和原始对话。" :
          `「${search.query}」 · ${loading ? "检索中…" : search.ms + " ms"}`}
      </div>
      {search && <>
        <h3 className={label}>记忆图谱{search.entities && ` · ${search.entities.length} 条`}</h3>
        {search.entities === null ? <p className={label}>图谱暂不可用，请稍后重试。</p> :
          search.entities?.length === 0 ? <p className={label}>没有匹配的记忆。</p> :
          search.entities?.map(entity => <article key={entity.type + entity.id} className={card} style={search.entities && search.entities.length > 8 ? OFFSCREEN_SEARCH_CARD_STYLE : undefined}>
            <button type="button" onClick={() => onEntity(entity.name)} className="max-w-full text-left font-semibold text-[var(--aurora-accent)] hover:underline">{entity.name}</button>
            <span className="ml-2 text-[var(--aurora-fg3)]">{entity.entity_type || "观察记录"}</span>
            <MarkdownViewer content={entity.summary || entity.content || ""} compactText />
          </article>)}
        <h3 className={label}>会话原文{passages && ` · ${passages.semantic_used ? "关键词与语义" : "关键词"}${passages.rerank_used ? " · 已重排" : ""}`}</h3>
        {passages === null ? <p className={label}>会话检索暂不可用，请稍后重试。</p> :
          passages?.results.length === 0 ? <p className={label}>没有匹配的会话。</p> :
          passages?.results.map(hit => <article key={hit.id} className={card} style={passages.results.length > 8 ? OFFSCREEN_SEARCH_CARD_STYLE : undefined}>
            <div className="mb-1 flex flex-wrap justify-between gap-1">
              <Link href={`/documents/${encodeURIComponent(hit.id)}#passage`} onClick={() => rememberPassage(hit)} prefetch={false} className="min-w-0 font-semibold text-[var(--aurora-accent)] hover:underline">{hit.title || "打开原文"}</Link>
              <span className="text-[var(--aurora-fg3)]">{hit.tool_id} · {hit.happened_at?.slice(0, 10)} · 定位原文</span>
            </div>
            <MarkdownViewer content={hit.snippet} compactText />
          </article>)}
      </>}
    </section>
  );
}
