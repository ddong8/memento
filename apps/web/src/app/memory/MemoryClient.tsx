"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { getApiBase, api, type ProfileState } from "@/lib/api-client";
import { apiFetch } from "@/lib/api/http";
import { dedupeFetch } from "@/lib/request-dedupe";
import { registerAskCacheCleanup } from "@/lib/ask/cache-reset";
import { logWebDiag } from "@/lib/diag-log";
import { type EntityDetail, fetchEntityDetail, findEntityDetail, type MemoryGet } from "@/lib/memory-entity";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass, Skeleton } from "@/components/aurora/primitives";
import CognitiveCompass from "@/components/memory/CognitiveCompass";
import type { GalaxyNode, GalaxyEdge } from "@/components/memory/MemoryGalaxy3D";
import { MemoryHolographicInspector } from "@/components/memory/MemoryHolographicInspector";
import { MemoryRightWingHeader } from "@/components/memory/MemoryRightWingHeader";
import { MemoryTreeTab } from "@/components/memory/MemoryTreeTab";
import { MemoryEntityTab } from "@/components/memory/MemoryEntityTab";
import {
  areMemoryTreesEqual,
  countMemoryTreeLeaves,
  filterMemoryTree,
  type MemoryStats,
  type MemoryTreeNode,
  type MemoryWingTab,
} from "@/components/memory/memory-types";

export { areMemoryTreesEqual, type MemoryTreeNode } from "@/components/memory/memory-types";

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false },
);

const MemorySearch = dynamic(
  () => import("@/components/memory/MemorySearch"),
  { ssr: false },
);

const DreamingPanel = dynamic(
  () => import("@/components/memory/DreamingPanel"),
  { ssr: false },
);

const ShareModal = dynamic(
  () => import("@/components/ShareModal").then((m) => m.ShareModal),
  { ssr: false },
);

const MemoryGalaxy3D = dynamic(
  () => import("@/components/memory/MemoryGalaxy3D"),
  { ssr: false },
);

interface CachedMemoryData {
  nodes: GalaxyNode[];
  edges: GalaxyEdge[];
  stats: MemoryStats | null;
  profileState: ProfileState | null;
  memoryTree: MemoryTreeNode[];
  markdownContent: string;
}

let cachedMemoryData: CachedMemoryData | null = null;

function ensureCachedMemoryData(): CachedMemoryData {
  if (!cachedMemoryData) {
    cachedMemoryData = {
      nodes: [],
      edges: [],
      stats: null,
      profileState: null,
      memoryTree: [],
      markdownContent: "",
    };
  }
  return cachedMemoryData;
}

/** Clear module-level memory page cache on logout, account switch, or API base switch. */
export function clearMemoryClientCache(): void {
  cachedMemoryData = null;
}

registerAskCacheCleanup(clearMemoryClientCache);
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", clearMemoryClientCache);
}

const getMemory: MemoryGet = async (path) => {
  try {
    const data = await dedupeFetch(
      `get:${getApiBase()}${path}`,
      () => apiFetch<unknown>(path),
      5_000,
    );
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return new Response(null, { status: 500 });
  }
};

export default function MemoryPage() {
  const pathname = usePathname();
  const isRouteActive = pathname === "/memory";

  // Navigation tab for Right Wing
  const [activeTab, setActiveTab] = useState<MemoryWingTab>("tree");
  const [searchVisited, setSearchVisited] = useState(false);

  // Profile & stats
  const [, setProfileState] = useState<ProfileState | null>(() => cachedMemoryData?.profileState ?? null);
  const [stats, setStats] = useState<MemoryStats | null>(() => cachedMemoryData?.stats ?? null);

  // 3D Galaxy Graph State
  const [nodes, setNodes] = useState<GalaxyNode[]>(() => cachedMemoryData?.nodes ?? []);
  const [edges, setEdges] = useState<GalaxyEdge[]>(() => cachedMemoryData?.edges ?? []);
  const [selectedEntity, setSelectedEntity] = useState<EntityDetail | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [filterType, setFilterType] = useState<string>("");
  const [dreamingActive, setDreamingActive] = useState<boolean>(false);

  // Core Memory Tree State
  const [memoryTree, setMemoryTree] = useState<MemoryTreeNode[]>(() => cachedMemoryData?.memoryTree ?? []);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => {
    const paths = new Set<string>();
    (cachedMemoryData?.memoryTree || []).forEach((r) => {
      if (r.tree_path) paths.add(r.tree_path);
      r.children?.forEach((c) => {
        if (c.tree_path) paths.add(c.tree_path);
      });
    });
    return paths;
  });
  const [treeFilter, setTreeFilter] = useState("");
  const [selectedDimension, setSelectedDimension] = useState<string | null>(null);
  const [isTreeLoading, setIsTreeLoading] = useState(() => !cachedMemoryData?.memoryTree?.length);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  // Markdown Document State
  const [markdownContent, setMarkdownContent] = useState<string>(() => cachedMemoryData?.markdownContent ?? "");
  const [isMarkdownLoading, setIsMarkdownLoading] = useState(() => !cachedMemoryData?.markdownContent);

  // Search State
  const [entitySearchQuery, setEntitySearchQuery] = useState("");
  const [entityVisibleCount, setEntityVisibleCount] = useState(60);

  const normalizedQuery = useDeferredValue(entitySearchQuery.trim().toLowerCase());
  const filteredEntityNodes = useMemo(() => {
    return nodes.filter((n) => {
      if (filterType && n.type !== filterType) return false;
      if (!normalizedQuery) return true;
      const q = normalizedQuery;
      return (
        n.name.toLowerCase().includes(q) ||
        n.type.toLowerCase().includes(q) ||
        (n.summary && n.summary.toLowerCase().includes(q))
      );
    });
  }, [nodes, filterType, normalizedQuery]);
  const visibleEntityNodes = useMemo(
    () => filteredEntityNodes.slice(0, entityVisibleCount),
    [filteredEntityNodes, entityVisibleCount],
  );

  // Share & Notice
  const [shareOpen, setShareOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Fullscreen Theater & Panel Collapse State (Default: True for 100% 3D Cognitive Nebula)
  const [isPanelCollapsed, setIsPanelCollapsed] = useState(true);
  const cockpitRef = useRef<HTMLDivElement>(null);

  const togglePhysicalFullscreen = () => {
    if (!document.fullscreenElement) {
      cockpitRef.current?.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  };

  // 1. Load Tree Data when selectedDimension changes
  useEffect(() => {
    let cancelled = false;
    const param = selectedDimension ? `?category=${encodeURIComponent(selectedDimension)}` : "";
    const path = `/api/memory/core/tree${param}`;
    dedupeFetch(
      `get:${getApiBase()}${path}`,
      () => apiFetch<{ tree?: MemoryTreeNode[] }>(path),
      5_000,
    )
      .then((data) => {
        if (cancelled) return;
        const tree: MemoryTreeNode[] = data?.tree || [];
        setMemoryTree((prev) => (areMemoryTreesEqual(prev, tree) ? prev : tree));
        const paths = new Set<string>();
        tree.forEach((r) => {
          if (r.tree_path) paths.add(r.tree_path);
          r.children?.forEach((c) => {
            if (c.tree_path) paths.add(c.tree_path);
          });
        });
        setExpandedPaths(paths);
        if (!selectedDimension) {
          ensureCachedMemoryData().memoryTree = tree;
        }
      })
      .catch((err) => {
        logWebDiag("memory.tree_load_failed", err, { selectedDimension });
      })
      .finally(() => {
        if (!cancelled) setIsTreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDimension]);

  // 2. Load Graph Data (with Shallow Diffing to Avoid Recreating WebGL Scene)
  useEffect(() => {
    let cancelled = false;
    const params = filterType ? `?entity_type=${encodeURIComponent(filterType)}&limit=200` : "?limit=200";
    const path = `/api/memory/graph${params}`;
    dedupeFetch(
      `get:${getApiBase()}${path}`,
      () => apiFetch<{ nodes?: GalaxyNode[]; edges?: GalaxyEdge[] }>(path),
      5_000,
    )
      .then((data) => {
        if (cancelled) return;
        const graphNodes: GalaxyNode[] = (data?.nodes || []).map((n: GalaxyNode) => ({
          id: String(n.id),
          name: n.name || "未命名节点",
          type: n.type || "default",
          summary: n.summary || null,
        }));
        const graphEdges: GalaxyEdge[] = (data?.edges || []).map((e: GalaxyEdge) => ({
          source: String(e.source),
          target: String(e.target),
          type: e.type || "relates_to",
          strength: typeof e.strength === "number" ? e.strength : 1,
        }));

        // Diff check to preserve object references and prevent WebGL scene re-mount
        setNodes((prev) => {
          if (
            prev.length === graphNodes.length &&
            prev.every(
              (p, i) =>
                p.id === graphNodes[i]?.id &&
                p.name === graphNodes[i]?.name &&
                p.type === graphNodes[i]?.type,
            )
          ) {
            return prev;
          }
          return graphNodes;
        });

        setEdges((prev) => {
          if (
            prev.length === graphEdges.length &&
            prev.every(
              (p, i) =>
                p.source === graphEdges[i]?.source &&
                p.target === graphEdges[i]?.target,
            )
          ) {
            return prev;
          }
          return graphEdges;
        });

        if (!filterType) {
          const entry = ensureCachedMemoryData();
          entry.nodes = graphNodes;
          entry.edges = graphEdges;
        }
      })
      .catch((err) => {
        logWebDiag("memory.graph_load_failed", err, { filterType });
      });
    return () => {
      cancelled = true;
    };
  }, [filterType]);

  // 3. Initial Mount: stats & profile (MEMORY.md is lazy-loaded only when the markdown tab opens)
  useEffect(() => {
    let cancelled = false;
    const statsPath = "/api/memory/stats";
    dedupeFetch(
      `get:${getApiBase()}${statsPath}`,
      () => apiFetch<MemoryStats>(statsPath),
      5_000,
    )
      .then((s) => {
        if (cancelled) return;
        setStats(s);
        ensureCachedMemoryData().stats = s;
      })
      .catch((err) => {
        logWebDiag("memory.stats_load_failed", err);
      });
    api
      .getProfile()
      .then((p) => {
        if (cancelled) return;
        setProfileState(p);
        ensureCachedMemoryData().profileState = p;
      })
      .catch((err) => {
        logWebDiag("memory.profile_load_failed", err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 4. Lazy-load MEMORY.md only when the user actually opens the markdown tab
  useEffect(() => {
    if (activeTab !== "markdown") return;
    if (cachedMemoryData?.markdownContent) return;
    let cancelled = false;
    const path = "/api/memory/core/markdown";
    dedupeFetch(
      `get:${getApiBase()}${path}`,
      () => apiFetch<{ markdown?: string } | string>(path),
      5_000,
    )
      .then((data) => {
        if (cancelled) return;
        const md = typeof data === "string" ? data : (data?.markdown || "");
        setMarkdownContent(md);
        ensureCachedMemoryData().markdownContent = md;
      })
      .catch(() => {
        if (!cancelled) setMarkdownContent("未能获取 MEMORY.md 全文");
      })
      .finally(() => {
        if (!cancelled) setIsMarkdownLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab]);

  const entitySelectSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      entitySelectSeqRef.current += 1;
    };
  }, []);

  // 5. Select & Fetch Entity Detail
  const handleSelectNode = async (node: GalaxyNode | null) => {
    const seq = ++entitySelectSeqRef.current;
    if (!node) {
      setSelectedNodeId(null);
      setSelectedEntity(null);
      return;
    }
    setSelectedNodeId(node.id);
    const detail = await fetchEntityDetail(node.id, getMemory);
    if (seq !== entitySelectSeqRef.current) return;
    setSelectedEntity(
      detail ?? {
        id: node.id,
        name: node.name,
        type: node.type,
        summary: node.summary,
        observations: [],
        outgoing_relations: [],
        incoming_relations: [],
      },
    );
    setActiveTab("entity");
  };

  // Jump from right-wing relation, search hit or rule-tree item into node
  const handleJumpToEntity = async (entityIdOrName: string) => {
    const targetNode = nodes.find(
      (n) => n.id === entityIdOrName || n.name.toLowerCase() === entityIdOrName.toLowerCase(),
    );
    if (targetNode) {
      void handleSelectNode(targetNode);
      return;
    }
    const seq = ++entitySelectSeqRef.current;
    const detail = await findEntityDetail(entityIdOrName, getMemory);
    if (seq !== entitySelectSeqRef.current) return;
    if (!detail) {
      setNotice(`图谱中没有与「${entityIdOrName}」对应的实体`);
      return;
    }
    setSelectedEntity(detail);
    setSelectedNodeId(detail.id);
    setActiveTab("entity");
  };

  // 6. Tree Path & Clipboard helpers
  const togglePath = (path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const copyPath = (path: string) => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void Promise.resolve(navigator.clipboard.writeText(path))
      .then(() => {
        setCopyFeedback(path);
        setTimeout(() => setCopyFeedback((cur) => (cur === path ? null : cur)), 1500);
      })
      .catch(() => {
        setNotice("剪贴板不可用，请手动复制");
      });
  };

  const copyEntityName = (name: string) => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void Promise.resolve(navigator.clipboard.writeText(name))
      .then(() => setNotice(`已复制实体名称「${name}」到剪贴板`))
      .catch(() => setNotice("剪贴板不可用，请手动复制"));
  };

  const effectiveTree = useMemo(
    () => filterMemoryTree(memoryTree, treeFilter),
    [memoryTree, treeFilter],
  );
  const totalLeaves = useMemo(
    () => effectiveTree.reduce((acc, n) => acc + countMemoryTreeLeaves(n), 0),
    [effectiveTree],
  );

  const entityCount = nodes.length || stats?.entities || 0;
  const edgeCount = edges.length || stats?.relations || 0;

  return (
    <div className="memento-stage-shell h-[calc(100dvh-4.5rem)] sm:h-[calc(100dvh-6rem)] max-h-[calc(100dvh-4.5rem)] sm:max-h-[calc(100dvh-6rem)] flex flex-col gap-1.5 overflow-hidden">
      {/* 1. 统一顶栏 (Ultra-Refined Single-Row Cockpit Header) */}
      <div className="flex items-center justify-between gap-2 py-0.5 shrink-0">
        <div className="hidden sm:flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-xl flex items-center justify-center bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] shadow-xs shrink-0">
            <Icon name="layers" size={16} />
          </div>
          <div className="flex items-center gap-1.5 min-w-0">
            <h1 className="text-xs sm:text-base font-bold text-[var(--aurora-fg1)] tracking-tight truncate">
              长期记忆
            </h1>
            <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] hidden md:flex items-center gap-1 font-mono shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)] breathing-glow-emerald" />
              {entityCount} 实体 · {edgeCount} 关联
            </span>
          </div>
        </div>

        {/* Action Controls (single-row scrollable on phones, never wraps into 2 rows) */}
        <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto no-scrollbar w-full sm:w-auto justify-between sm:justify-end">
          <button
            type="button"
            onClick={() => {
              setIsPanelCollapsed(false);
              setActiveTab("dreaming");
              setNotice("已就绪夜间梦境控制台，可手动唤醒记忆深度蒸馏提炼");
            }}
            className="h-8 px-2.5 rounded-lg text-xs font-medium text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] flex items-center gap-1.5 transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] cursor-pointer shrink-0 whitespace-nowrap"
          >
            <Icon name="moon" size={13} style={{ color: "var(--aurora-accent)" }} />
            <span>梦境提炼</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setIsPanelCollapsed(false);
              setActiveTab("markdown");
            }}
            className="h-8 px-2.5 rounded-lg text-xs font-medium text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] flex items-center gap-1.5 transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] cursor-pointer shrink-0 whitespace-nowrap"
          >
            <Icon name="file_text" size={13} />
            <span>MEMORY.md</span>
          </button>
          <Btn
            variant="glass"
            size="sm"
            icon="external_link"
            onClick={() => setShareOpen(true)}
            className="!h-8 shrink-0"
          >
            分享图谱
          </Btn>
        </div>
      </div>

      {/* Cognitive Compass Compact Header Bar (36px Height) */}
      <div className="shrink-0">
        <CognitiveCompass
          currentTab="memory"
          variant="compact"
          summaryStats={{
            memoryCount: totalLeaves || 0,
            syncedTargetsCount: 5,
          }}
        />
      </div>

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

      {/* 2. 一屏全景双翼驾驶舱 (Unified Single-Screen Twin Cockpit) */}
      <div ref={cockpitRef} className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-2.5 min-h-0 overflow-hidden relative">
        {/* 左翼: 3D 认知星云主舞台 (支持 100% 满屏沉浸与分屏联动) */}
        <div
          className={`h-full flex flex-col min-h-0 relative rounded-2xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-surface)] shadow-sm transition-[width,border-color] duration-300 ${
            isPanelCollapsed ? "lg:col-span-12 w-full" : "lg:col-span-5"
          }`}
        >
          <MemoryGalaxy3D
            nodes={nodes}
            edges={edges}
            selectedNodeId={selectedNodeId}
            onSelectNode={handleSelectNode}
            filterType={filterType}
            onFilterChange={setFilterType}
            dreamingActive={dreamingActive}
            isPanelCollapsed={isPanelCollapsed}
            onToggleCollapse={() => setIsPanelCollapsed(!isPanelCollapsed)}
            onToggleFullscreen={togglePhysicalFullscreen}
            isPaused={!isRouteActive}
            className="w-full h-full"
          />

          {/* 3D 场景内全息实体详情视窗 */}
          {selectedEntity ? (
            <MemoryHolographicInspector
              entity={selectedEntity}
              onClose={() => void handleSelectNode(null)}
              onJumpToEntity={(idOrName) => void handleJumpToEntity(idOrName)}
              onCopyName={copyEntityName}
              onOpenSidePanel={() => {
                setIsPanelCollapsed(false);
                setActiveTab("entity");
              }}
            />
          ) : (
            <div className="absolute bottom-[52px] left-3 right-3 pointer-events-none text-center">
              <span className="inline-block max-w-full truncate align-bottom text-[11px] font-mono text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)]/85 backdrop-blur-md px-3 py-1 rounded-full border border-[var(--aurora-border)] pointer-events-auto">
                <span className="sm:hidden">单指拖动旋转 · 双指缩放 · 点击星晶展开详情</span>
                <span className="hidden sm:inline">按住左键 360° 旋转 · 滚轮缩放 · 点击星晶在 3D 页面直接展开全息详情</span>
              </span>
            </div>
          )}
        </div>

        {/* 右翼 (7 列 / 58%): 知识准则树、拓扑与梦境提炼中枢 */}
        {!isPanelCollapsed && (
          <div className="max-lg:fixed max-lg:inset-0 max-lg:z-50 max-lg:rounded-none max-lg:border-none memento-fullscreen-panel lg:col-span-7 h-full flex flex-col min-h-0 bg-[var(--aurora-surface)] max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] rounded-2xl border border-[var(--aurora-border)] shadow-md overflow-hidden memento-sheet-up">
            <MemoryRightWingHeader
              activeTab={activeTab}
              totalLeaves={totalLeaves}
              entityCount={entityCount}
              edgeCount={edgeCount}
              selectedEntityName={selectedEntity?.name ?? null}
              treeFilter={treeFilter}
              onSelectTab={(tb) => {
                if (tb === "search") setSearchVisited(true);
                setActiveTab(tb);
              }}
              onCollapsePanel={() => setIsPanelCollapsed(true)}
              onTreeFilterChange={setTreeFilter}
            />

            {/* 内容滚动主视口 */}
            <div
              className="flex-1 overflow-y-auto overscroll-contain px-3 pt-3 pb-4 max-lg:pb-[calc(var(--memento-tabbar-inset,0px)+env(safe-area-inset-bottom,0px)+28px)] sm:p-3.5 space-y-3 min-h-0 scrollbar-thin"
              style={{ WebkitOverflowScrolling: "touch" }}
            >
              {/* Mobile compact single-row 3-column KPI strip */}
              <div className="grid grid-cols-3 gap-1.5 lg:hidden">
                <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                  <div className="text-sm font-bold text-[var(--aurora-success)] font-mono tabular-nums leading-tight">
                    {totalLeaves || 0}
                  </div>
                  <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">长效准则</div>
                </div>
                <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                  <div className="text-sm font-bold text-[var(--aurora-info)] font-mono tabular-nums leading-tight">
                    {entityCount}
                  </div>
                  <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">星晶 · {edgeCount} 链</div>
                </div>
                <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                  <div className="text-sm font-bold text-[var(--aurora-accent)] font-mono leading-tight">就绪</div>
                  <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">梦境蒸馏</div>
                </div>
              </div>

              {activeTab === "tree" && (
                <MemoryTreeTab
                  tree={effectiveTree}
                  isLoading={isTreeLoading}
                  selectedDimension={selectedDimension}
                  expandedPaths={expandedPaths}
                  copyFeedback={copyFeedback}
                  onSelectDimension={(dim) => {
                    setSelectedDimension(dim);
                    if (!cachedMemoryData?.memoryTree?.length) setIsTreeLoading(true);
                  }}
                  onTogglePath={togglePath}
                  onCopyPath={copyPath}
                  onJumpToEntity={(idOrName) => void handleJumpToEntity(idOrName)}
                />
              )}

              {activeTab === "entity" && (
                <MemoryEntityTab
                  selectedEntity={selectedEntity}
                  totalNodesCount={nodes.length}
                  filteredEntityNodes={filteredEntityNodes}
                  visibleEntityNodes={visibleEntityNodes}
                  entitySearchQuery={entitySearchQuery}
                  entityVisibleCount={entityVisibleCount}
                  filterType={filterType}
                  onSelectNode={(node) => void handleSelectNode(node)}
                  onJumpToEntity={(idOrName) => void handleJumpToEntity(idOrName)}
                  onSearchQueryChange={(q) => {
                    setEntitySearchQuery(q);
                    setEntityVisibleCount(60);
                  }}
                  onFilterTypeChange={setFilterType}
                  onLoadMore={() => setEntityVisibleCount((c) => c + 60)}
                />
              )}

              {activeTab === "dreaming" && (
                <div className="space-y-3 memento-fade-in">
                  <div className="p-3 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Icon name="moon" size={15} />
                      <div>
                        <div className="text-xs font-bold text-[var(--aurora-fg1)]">记忆梦境提炼 · 深度自进化</div>
                        <div className="text-[10px] text-[var(--aurora-fg4)]">
                          触发时左翼 3D 星云将同步呈现金色引力坍缩与超新星聚变
                        </div>
                      </div>
                    </div>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] font-bold">
                      主动唤醒
                    </span>
                  </div>
                  <DreamingPanel onDreamingChange={(active) => setDreamingActive(active)} />
                </div>
              )}

              {searchVisited && (
                <div hidden={activeTab !== "search"} className="min-w-0">
                  <MemorySearch onEntity={handleJumpToEntity} />
                </div>
              )}

              {activeTab === "markdown" && (
                <div className="space-y-3 memento-fade-in">
                  <div className="p-3 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                      <span className="text-xs font-bold text-[var(--aurora-fg1)]">MEMORY.md 全局规范</span>
                      <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                        已自动写入本地各大 Agent 工作空间
                      </span>
                    </div>
                    <Btn
                      variant="glass"
                      size="sm"
                      icon="copy"
                      onClick={() => {
                        if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
                        void Promise.resolve(navigator.clipboard.writeText(markdownContent))
                          .then(() => setNotice("已复制 MEMORY.md 全文到剪贴板"))
                          .catch(() => setNotice("剪贴板不可用，请手动复制"));
                      }}
                    >
                      复制全文
                    </Btn>
                  </div>

                  <div className="p-4 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
                    {isMarkdownLoading ? (
                      <div className="space-y-2.5">
                        <Skeleton width="34%" height={18} />
                        <Skeleton width="92%" height={13} />
                        <Skeleton width="84%" height={13} />
                        <Skeleton width="68%" height={13} />
                      </div>
                    ) : (
                      <div className="max-w-none text-xs leading-relaxed">
                        <MarkdownViewer content={markdownContent} />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 当处于全屏铺满模式时，桌面端右侧边缘浮动的展开业务中枢悬浮岛 */}
        {isPanelCollapsed && (
          <button
            type="button"
            onClick={() => setIsPanelCollapsed(false)}
            className="hidden lg:flex absolute right-4 top-1/2 -translate-y-1/2 z-30 px-3.5 py-2 rounded-2xl bg-[var(--aurora-surface-solid)]/95 hover:bg-[var(--aurora-surface-solid)] backdrop-blur-xl border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] shadow-xl transition-[background-color,border-color,transform,box-shadow] duration-200 items-center gap-2 group text-xs font-mono memento-slide-in-right hover:scale-105 active:scale-95 cursor-pointer"
            aria-label="展开右侧知识准则中枢"
          >
            <Icon name="chevron_left" size={14} className="text-[var(--aurora-accent)] group-hover:-translate-x-0.5 transition-transform" />
            <span className="font-semibold tracking-wide">展开控制台</span>
          </button>
        )}
      </div>

      {shareOpen && (
        <ShareModal
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          kind="memory"
          targetId="all"
          title="分享知识图谱"
        />
      )}
    </div>
  );
}
