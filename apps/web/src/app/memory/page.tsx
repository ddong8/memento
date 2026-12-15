"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { getApiBase, authFetch, api, type ProfileState } from "@/lib/api-client";
import { type EntityDetail, fetchEntityDetail, findEntityDetail, type MemoryGet, parseScenario } from "@/lib/memory-entity";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass, Skeleton } from "@/components/aurora/primitives";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import DreamingPanel from "@/components/memory/DreamingPanel";
import CognitiveCompass from "@/components/memory/CognitiveCompass";
import type { GalaxyNode, GalaxyEdge } from "@/components/memory/MemoryGalaxy3D";

const ShareModal = dynamic(
  () => import("@/components/ShareModal").then((m) => m.ShareModal),
  { ssr: false }
);

const MemoryGalaxy3D = dynamic(
  () => import("@/components/memory/MemoryGalaxy3D"),
  { ssr: false }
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

interface MemoryStats {
  entities: number;
  relations: number;
  observations: number;
  embeddings: number;
  entity_types: Record<string, number>;
}

const getMemory: MemoryGet = (path) => authFetch(`${getApiBase()}${path}`);

interface MemoryTreeNode {
  id: string;
  name: string;
  title?: string;
  category: string;
  tree_path: string;
  is_folder: boolean;
  key?: string;
  content?: string;
  confidence?: number;
  source?: string;
  children?: MemoryTreeNode[];
}

const TYPE_COLORS: Record<string, string> = {
  project: "#10B981",
  technology: "#38BDF8",
  concept: "#A855F7",
  tool: "#F59E0B",
  rule: "#EF4444",
  person: "#EC4899",
  default: "#94A3B8",
};

const CATEGORY_COLORS: Record<string, string> = {
  project: "#10b981",
  architecture: "#38bdf8",
  rule: "#ef4444",
  rules: "#ef4444",
  tools: "#f59e0b",
  tool: "#f59e0b",
  preference: "#a855f7",
  general: "#64748b",
};

interface SearchResult {
  name: string;
  entity_type?: string;
  type?: string;
  summary?: string | null;
  content?: string;
}

export default function MemoryPage() {
  const pathname = usePathname();
  const isRouteActive = pathname === "/memory";

  // Navigation tab for Right Wing
  const [activeTab, setActiveTab] = useState<"tree" | "entity" | "dreaming" | "search" | "markdown">("tree");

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
  const [isTreeLoading, setIsTreeLoading] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  // Markdown Document State
  const [markdownContent, setMarkdownContent] = useState<string>(() => cachedMemoryData?.markdownContent ?? "");
  const [isMarkdownLoading, setIsMarkdownLoading] = useState(false);

  // Search State
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [entitySearchQuery, setEntitySearchQuery] = useState("");
  const [entityVisibleCount, setEntityVisibleCount] = useState(60);

  const filteredEntityNodes = useMemo(() => {
    return nodes.filter((n) => {
      if (filterType && n.type !== filterType) return false;
      if (!entitySearchQuery.trim()) return true;
      const q = entitySearchQuery.toLowerCase().trim();
      return (
        n.name.toLowerCase().includes(q) ||
        n.type.toLowerCase().includes(q) ||
        (n.summary && n.summary.toLowerCase().includes(q))
      );
    });
  }, [nodes, filterType, entitySearchQuery]);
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

  // 1. Load Tree Data
  const loadMemoryTree = useCallback(async () => {
    if (!cachedMemoryData?.memoryTree?.length) {
      setIsTreeLoading(true);
    }
    try {
      const param = selectedDimension ? `?category=${selectedDimension}` : "";
      const res = await authFetch(`${getApiBase()}/api/memory/core/tree${param}`);
      const data = await res.json();
      const tree: MemoryTreeNode[] = data.tree || [];
      setMemoryTree((prev) => {
        if (JSON.stringify(prev) === JSON.stringify(tree)) return prev;
        return tree;
      });
      const paths = new Set<string>();
      tree.forEach((r) => {
        if (r.tree_path) paths.add(r.tree_path);
        r.children?.forEach((c) => {
          if (c.tree_path) paths.add(c.tree_path);
        });
      });
      setExpandedPaths(paths);
      if (!selectedDimension) {
        if (cachedMemoryData) {
          cachedMemoryData.memoryTree = tree;
        } else {
          cachedMemoryData = {
            nodes: [],
            edges: [],
            stats: null,
            profileState: null,
            memoryTree: tree,
            markdownContent: "",
          };
        }
      }
    } catch {
      // ignore
    } finally {
      setIsTreeLoading(false);
    }
  }, [selectedDimension]);

  // 2. Load Graph Data (with Shallow Diffing to Avoid Recreating WebGL Scene)
  const loadGraph = useCallback(async () => {
    try {
      const params = filterType ? `?entity_type=${filterType}&limit=200` : "?limit=200";
      const res = await authFetch(`${getApiBase()}/api/memory/graph${params}`);
      const data = await res.json();
      const graphNodes: GalaxyNode[] = (data.nodes || []).map((n: GalaxyNode) => ({
        id: String(n.id),
        name: n.name || "未命名节点",
        type: n.type || "default",
        summary: n.summary || null,
      }));
      const graphEdges: GalaxyEdge[] = (data.edges || []).map((e: GalaxyEdge) => ({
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
              p.type === graphNodes[i]?.type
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
              p.target === graphEdges[i]?.target
          )
        ) {
          return prev;
        }
        return graphEdges;
      });

      if (!filterType) {
        if (cachedMemoryData) {
          cachedMemoryData.nodes = graphNodes;
          cachedMemoryData.edges = graphEdges;
        } else {
          cachedMemoryData = {
            nodes: graphNodes,
            edges: graphEdges,
            stats: null,
            profileState: null,
            memoryTree: [],
            markdownContent: "",
          };
        }
      }
    } catch {
      // ignore
    }
  }, [filterType]);

  // 3. Load Markdown
  const loadMemoryMarkdown = useCallback(async () => {
    if (!cachedMemoryData?.markdownContent) {
      setIsMarkdownLoading(true);
    }
    try {
      const res = await authFetch(`${getApiBase()}/api/memory/core/markdown`);
      const data = await res.json();
      const md = data.markdown || data || "";
      setMarkdownContent(md);
      if (cachedMemoryData) {
        cachedMemoryData.markdownContent = md;
      }
    } catch {
      setMarkdownContent("未能获取 MEMORY.md 全文");
    } finally {
      setIsMarkdownLoading(false);
    }
  }, []);

  // 4. Initial Mount
  useEffect(() => {
    authFetch(`${getApiBase()}/api/memory/stats`)
      .then((r) => r.json())
      .then((s) => {
        setStats(s);
        if (cachedMemoryData) cachedMemoryData.stats = s;
      })
      .catch(() => {});
    api
      .getProfile()
      .then((p) => {
        setProfileState(p);
        if (cachedMemoryData) cachedMemoryData.profileState = p;
      })
      .catch(() => {});
    loadMemoryTree();
    loadGraph();
    loadMemoryMarkdown();
  }, [loadGraph, loadMemoryTree, loadMemoryMarkdown]);

  // 5. Select & Fetch Entity Detail
  const handleSelectNode = async (node: GalaxyNode | null) => {
    if (!node) {
      setSelectedNodeId(null);
      setSelectedEntity(null);
      return;
    }
    setSelectedNodeId(node.id);
    const detail = await fetchEntityDetail(node.id, getMemory);
    setSelectedEntity(
      detail ?? {
        id: node.id,
        name: node.name,
        type: node.type,
        summary: node.summary,
        observations: [],
        outgoing_relations: [],
        incoming_relations: [],
      }
    );
    setActiveTab("entity");
  };

  // Jump from right-wing relation, search hit or rule-tree item into node
  const handleJumpToEntity = async (entityIdOrName: string) => {
    // Try matching node in current galaxy
    const targetNode = nodes.find(
      (n) => n.id === entityIdOrName || n.name.toLowerCase() === entityIdOrName.toLowerCase()
    );
    if (targetNode) {
      handleSelectNode(targetNode);
      return;
    }
    const detail = await findEntityDetail(entityIdOrName, getMemory);
    if (!detail) {
      // e.g. a core-memory rule: its key is not an entity
      setNotice(`图谱中没有与「${entityIdOrName}」对应的实体`);
      return;
    }
    setSelectedEntity(detail);
    setSelectedNodeId(detail.id);
    setActiveTab("entity");
  };

  // 6. Tree Path helpers
  const togglePath = (path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const copyPath = (path: string) => {
    navigator.clipboard.writeText(path);
    setCopyFeedback(path);
    setTimeout(() => setCopyFeedback(null), 1500);
  };

  // Filter tree
  const filterTree = (treeNodes: MemoryTreeNode[], q: string): MemoryTreeNode[] => {
    if (!q) return treeNodes;
    const query = q.toLowerCase().trim();
    const result: MemoryTreeNode[] = [];

    for (const node of treeNodes) {
      const name = (node.name || "").toLowerCase();
      const title = (node.title || "").toLowerCase();
      const key = (node.key || "").toLowerCase();
      const content = (node.content || "").toLowerCase();
      const treePath = (node.tree_path || "").toLowerCase();

      const selfMatches = name.includes(query) || title.includes(query) || key.includes(query) || content.includes(query) || treePath.includes(query);

      if (node.is_folder) {
        const filteredChildren = filterTree(node.children || [], q);
        if (selfMatches || filteredChildren.length > 0) {
          result.push({
            ...node,
            children: filteredChildren.length > 0 ? filteredChildren : node.children,
          });
        }
      } else if (selfMatches) {
        result.push(node);
      }
    }
    return result;
  };

  const countLeaves = (node: MemoryTreeNode): number => {
    if (!node.is_folder) return 1;
    let sum = 0;
    for (const c of node.children || []) {
      sum += countLeaves(c);
    }
    return sum;
  };

  const effectiveTree = filterTree(memoryTree, treeFilter);
  // countLeaves is a pure helper (only walks node.children)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const totalLeaves = useMemo(() => effectiveTree.reduce((acc, n) => acc + countLeaves(n), 0), [effectiveTree]);

  // 7. Search Handler
  const handleSearch = async () => {
    if (!searchQuery.trim()) return;
    setIsSearching(true);
    try {
      const resp = await authFetch(`${getApiBase()}/api/memory/search?q=${encodeURIComponent(searchQuery)}`);
      setSearchResults(await resp.json());
      setActiveTab("search");
    } catch {
      // ignore
    } finally {
      setIsSearching(false);
    }
  };

  return (
    <div className="memento-stage-shell h-[calc(100dvh-4.5rem)] sm:h-[calc(100dvh-6rem)] max-h-[calc(100dvh-4.5rem)] sm:max-h-[calc(100dvh-6rem)] flex flex-col gap-2 overflow-hidden">
      {/* ─────────────────────────────────────────────────────────────
          1. 统一顶栏 (Ultra-Refined Single-Row Cockpit Header)
          ───────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between gap-2 pb-1 border-b border-[var(--aurora-border)] shrink-0">
        <div className="hidden sm:flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-xl flex items-center justify-center bg-[rgba(56,189,248,0.12)] text-[#38BDF8] shadow-xs shrink-0">
            <Icon name="layers" size={16} />
          </div>
          <div className="flex items-center gap-1.5 min-w-0">
            <h1 className="text-xs sm:text-base font-bold text-[var(--aurora-fg1)] tracking-tight truncate">
              长期记忆
            </h1>
            <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-[rgba(16,185,129,0.12)] text-[#10B981] hidden md:flex items-center gap-1 font-mono shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-[#10B981] breathing-glow-emerald" />
              {nodes.length || stats?.entities || 0} 实体 · {edges.length || stats?.relations || 0} 关联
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
            className="h-8 px-2.5 rounded-lg text-xs font-medium text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] flex items-center gap-1.5 transition-all cursor-pointer shrink-0 whitespace-nowrap"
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
            className="h-8 px-2.5 rounded-lg text-xs font-medium text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] flex items-center gap-1.5 transition-all cursor-pointer shrink-0 whitespace-nowrap"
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

      {/* ─────────────────────────────────────────────────────────────
          Cognitive Compass Compact Header Bar (36px Height)
          ───────────────────────────────────────────────────────────── */}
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

      {/* ─────────────────────────────────────────────────────────────
          2. 一屏全景双翼驾驶舱 (Unified Single-Screen Twin Cockpit)
          ───────────────────────────────────────────────────────────── */}
      <div ref={cockpitRef} className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-3 min-h-0 overflow-hidden relative">
        {/* ── 左翼: 3D 认知星云主舞台 (支持 100% 满屏沉浸与分屏联动) ── */}
        <div className={`h-full flex flex-col min-h-0 relative rounded-3xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-surface)] shadow-xl transition-all duration-300 ${
          isPanelCollapsed ? "lg:col-span-12 w-full" : "lg:col-span-5"
        }`}>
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

          {/* ── 3D 场景内全息实体详情视窗 (In-Scene 3D Holographic Inspector) ── */}
          {selectedEntity ? (
            <>
              {/* Mobile Backdrop to prevent touch bleed */}
              <div
                onClick={() => handleSelectNode(null)}
                className="sm:hidden absolute inset-0 z-25 bg-black/50 backdrop-blur-xs animate-in fade-in"
              />
              <div
                onTouchStart={(e) => e.stopPropagation()}
                className="absolute z-30 max-sm:inset-x-2 max-sm:bottom-2 max-sm:max-h-[70dvh] sm:top-14 sm:right-3 sm:bottom-3 sm:w-[380px] xl:w-[440px] rounded-2xl bg-[var(--aurora-surface-solid)]/96 backdrop-blur-xl border border-[var(--aurora-border-strong)] shadow-2xl flex flex-col overflow-hidden animate-in fade-in max-sm:slide-in-from-bottom-6 sm:slide-in-from-right-4 duration-300 pointer-events-auto"
              >
                {/* Mobile Drag Handle */}
                <div className="w-10 h-1 rounded-full bg-[var(--aurora-border-strong)] mx-auto my-1.5 sm:hidden shrink-0" />

              {/* 视窗 Header */}
              <div className="p-3 bg-[var(--aurora-surface-mute)] border-b border-[var(--aurora-border)] flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2 min-w-0 pr-2">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0 shadow-xs"
                    style={{ backgroundColor: TYPE_COLORS[selectedEntity.type] || "#38BDF8" }}
                  />
                  <h3 className="text-xs sm:text-sm font-bold text-[var(--aurora-fg1)] font-mono truncate">
                    {selectedEntity.name}
                  </h3>
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] shrink-0">
                    {selectedEntity.type}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleSelectNode(null)}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-border)] transition-all cursor-pointer"
                    aria-label="关闭全息详情"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              </div>

              {/* 视窗 Body: 知识摘要、突触关联与观察记录 */}
              <div className="flex-1 overflow-y-auto overscroll-contain p-3 space-y-3 min-h-0 scrollbar-thin text-xs" style={{ WebkitOverflowScrolling: "touch" }}>
                {/* 知识摘要 */}
                {selectedEntity.summary && (
                  <div className="p-2.5 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] leading-relaxed text-xs space-y-1.5">
                    {selectedEntity.stale_at && (
                      <div className="text-[11px]" style={{ color: "var(--aurora-warn)" }}>
                        描述可能已过时，不再注入给 AI：{selectedEntity.stale_reason || "之后的对话与它矛盾"}
                      </div>
                    )}
                    <div className={selectedEntity.stale_at ? "line-through opacity-60" : undefined}>
                      <MarkdownViewer content={selectedEntity.summary} compactText />
                    </div>
                  </div>
                )}

                {/* 合并来源：同名不同类型的实体并成这一个 */}
                {(() => {
                  const merged = (selectedEntity.aliases ?? []).filter((a) => a.merged_at);
                  if (merged.length === 0) return null;
                  return (
                    <div className="text-[11px] text-[var(--aurora-fg3)] leading-relaxed">
                      <span className="text-[var(--aurora-fg2)] font-bold">合并自 </span>
                      {merged.map((a, idx) => (
                        <span key={`${a.name}-${a.type}-${idx}`}>
                          {idx > 0 && "、"}
                          <span className="font-mono">{a.name}</span>
                          <span className="text-[var(--aurora-fg4)]">（{a.type}）</span>
                        </span>
                      ))}
                    </div>
                  );
                })()}

                {/* 突触拓扑互联 (Outgoing) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11.5px] font-bold text-[var(--aurora-fg2)]">
                    <span>指向的实体</span>
                    <span className="text-[11px] font-mono text-[var(--aurora-fg4)]">
                      {selectedEntity.outgoing_relations.length} 条
                    </span>
                  </div>
                  {selectedEntity.outgoing_relations.length === 0 ? (
                    <div className="text-[11px] text-[var(--aurora-fg4)] py-1 pl-1">暂无</div>
                  ) : (
                    <div className="space-y-1">
                      {selectedEntity.outgoing_relations.map((rel, idx) => (
                        <div
                          key={idx}
                          onClick={() => handleJumpToEntity(rel.target_name)}
                          className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-all flex items-center justify-between gap-2 group"
                        >
                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                            <span className="text-[11px] font-mono text-[var(--aurora-accent)] shrink-0">
                              --[{rel.relation}]--&gt;
                            </span>
                            <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                              {rel.target_name}
                            </span>
                          </div>
                          <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] shrink-0">
                            {rel.target_type}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 突触拓扑互联 (Incoming) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11.5px] font-bold text-[var(--aurora-fg2)]">
                    <span>被指向自</span>
                    <span className="text-[11px] font-mono text-[var(--aurora-fg4)]">
                      {selectedEntity.incoming_relations.length} 条
                    </span>
                  </div>
                  {selectedEntity.incoming_relations.length === 0 ? (
                    <div className="text-[11px] text-[var(--aurora-fg4)] py-1 pl-1">暂无</div>
                  ) : (
                    <div className="space-y-1">
                      {selectedEntity.incoming_relations.map((rel, idx) => (
                        <div
                          key={idx}
                          onClick={() => handleJumpToEntity(rel.source_name)}
                          className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-all flex items-center justify-between gap-2 group"
                        >
                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                            <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                              {rel.source_name}
                            </span>
                            <span className="text-[11px] font-mono text-[var(--aurora-accent)] shrink-0">
                              --[{rel.relation}]--&gt;
                            </span>
                          </div>
                          <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] shrink-0">
                            {rel.source_type}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 历史会话真实观察记录 */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11.5px] font-bold text-[var(--aurora-fg2)]">
                    <span>历史会话真实观察记录</span>
                    <span className="text-[11px] font-mono text-[var(--aurora-fg4)]">
                      {selectedEntity.observations.length} 条
                    </span>
                  </div>
                  {selectedEntity.observations.length === 0 ? (
                    <div className="text-[11px] text-[var(--aurora-fg4)] py-1 pl-1">
                      暂无底层观察沉淀，该星晶由准则系统直接定义
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {selectedEntity.observations.map((obs, i) => (
                        <div
                          key={i}
                          className="p-2.5 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-[12px] text-[var(--aurora-fg1)] leading-relaxed space-y-1"
                        >
                          <MarkdownViewer content={obs.content} compactText />
                          {obs.observed_at && (
                            <div className="text-[11px] font-mono text-[var(--aurora-fg4)] text-right">
                              {new Date(obs.observed_at).toLocaleString()}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* 视窗 Footer 操作栏 */}
              <div className="p-2.5 bg-[var(--aurora-surface-mute)] border-t border-[var(--aurora-border)] flex items-center justify-between shrink-0 text-[11px] font-mono">
                <span className="text-[var(--aurora-fg3)]">已选中</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(selectedEntity.name);
                      setNotice(`已复制实体名称「${selectedEntity.name}」到剪贴板`);
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] text-[var(--aurora-fg1)] transition-all flex items-center gap-1 cursor-pointer"
                    aria-label="复制实体名称"
                  >
                    <Icon name="copy" size={11} />
                    <span>复制</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsPanelCollapsed(false);
                      setActiveTab("entity");
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-[var(--aurora-accent)] text-white hover:opacity-90 transition-all flex items-center gap-1 shadow-sm cursor-pointer"
                    aria-label="展开右侧完整管理面板"
                  >
                    <Icon name="edit" size={11} />
                    <span>侧边面板</span>
                  </button>
                </div>
              </div>
            </div>
            </>
          ) : (
            // Above the galaxy's legend dock (it sat right on top of it), touch wording on a phone
            <div className="absolute bottom-[52px] left-3 right-3 pointer-events-none text-center">
              <span className="inline-block max-w-full truncate align-bottom text-[11px] font-mono text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)]/85 backdrop-blur-md px-3 py-1 rounded-full border border-[var(--aurora-border)] pointer-events-auto">
                <span className="sm:hidden">单指拖动旋转 · 双指缩放 · 点击星晶展开详情</span>
                <span className="hidden sm:inline">按住左键 360° 旋转 · 滚轮缩放 · 点击星晶在 3D 页面直接展开全息详情</span>
              </span>
            </div>
          )}
        </div>

        {/* ── 右翼 (7 列 / 58%): 知识准则树、拓扑与梦境提炼中枢 (移动端自适应全屏抽屉，桌面端双翼分屏) ── */}
        {!isPanelCollapsed && (
          <div className="max-lg:fixed max-lg:inset-0 max-lg:z-50 max-lg:rounded-none max-lg:border-none memento-fullscreen-panel lg:col-span-7 h-full flex flex-col min-h-0 bg-[var(--aurora-surface)] max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] rounded-3xl border border-[var(--aurora-border)] shadow-2xl overflow-hidden animate-in fade-in max-lg:slide-in-from-bottom-6 duration-300">
            {/* A. 顶部仪表盘概览与 Tab 导航区 (Sticky Header — compact on phones so list gets >75% height) */}
            <div className="px-3 py-2.5 sm:p-3 bg-[var(--aurora-thinking-header)] border-b border-[var(--aurora-border)] shrink-0 space-y-2">
              {/* Mobile Back Button to 3D */}
              <div className="flex items-center justify-between gap-2 lg:hidden pb-1.5 border-b border-[var(--aurora-border)]">
                <button
                  type="button"
                  onClick={() => setIsPanelCollapsed(true)}
                  className="px-2.5 py-1.5 min-h-[34px] rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-accent-soft)] text-xs font-semibold flex items-center gap-1.5 shrink-0 text-[var(--aurora-fg1)] border border-[var(--aurora-border)] cursor-pointer"
                >
                  <Icon name="arrow_left" size={14} />
                  <span>返回 3D 舞台</span>
                </button>
                <span className="text-[11px] font-mono text-[var(--aurora-fg3)] truncate tabular-nums">
                  {totalLeaves || 0} 准则 · {nodes.length || stats?.entities || 0} 星晶
                </span>
              </div>
              {/* 三列高级 KPI 态势磁贴（桌面端常驻顶部，手机端移入下方滚动区顶部避免吞掉半屏） */}
              <div className="hidden lg:grid lg:grid-cols-3 gap-2">
                {/* Tile 1: 知识准则条数 */}
                <div className="p-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[11px] text-[var(--aurora-fg3)]">长效准则库</div>
                    <div className="text-xs font-bold text-[#10B981] font-mono mt-0.5 tabular-nums">
                      {totalLeaves || 0} <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">条</span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[rgba(16,185,129,0.1)] text-[#10B981]">
                      分层索引
                    </span>
                  </div>
                </div>

                {/* Tile 2: 星云实体规模 */}
                <div className="p-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[11px] text-[var(--aurora-fg3)]">知识星晶实体</div>
                    <div className="text-xs font-bold text-[#38BDF8] font-mono mt-0.5 tabular-nums">
                      {nodes.length || stats?.entities || 0} <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">星晶</span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[rgba(56,189,248,0.1)] text-[#38BDF8]">
                      {edges.length || stats?.relations || 0} 关联
                    </span>
                  </div>
                </div>

                {/* Tile 3: 梦境蒸馏进化 */}
                <div className="p-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[11px] text-[var(--aurora-fg3)]">夜间梦境提炼</div>
                    <div className="text-xs font-bold text-[var(--aurora-accent)] font-mono mt-0.5">
                      持续蒸馏 <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">就绪</span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                      去重合并
                    </span>
                  </div>
                </div>
              </div>

              {/* Navigation Tabs Bar with Collapse Action */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5 min-w-0 flex-1">
                    {([
                      { id: "tree", icon: "layers" as const, label: `知识准则树 (${totalLeaves || 0})` },
                      { id: "entity", icon: "target" as const, label: `实体拓扑${selectedEntity ? ` · ${selectedEntity.name}` : ""}` },
                      { id: "dreaming", icon: "moon" as const, label: "梦境提炼" },
                      { id: "search", icon: "search" as const, label: "认知检索" },
                      { id: "markdown", icon: "file_text" as const, label: "MEMORY.md" },
                    ] as const).map((tb) => (
                      <button
                        key={tb.id}
                        type="button"
                        onClick={() => setActiveTab(tb.id)}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all border flex items-center gap-1.5 cursor-pointer shrink-0 ${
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
                    className="hidden lg:inline-flex items-center justify-center h-8 w-8 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-all shadow-2xs shrink-0 cursor-pointer"
                    aria-label="收起右侧面板"
                  >
                    <Icon name="sidebar" size={14} />
                  </button>
                </div>

                {/* Filter search input (16px on mobile to prevent iOS Safari auto-zoom) */}
                {activeTab === "tree" && (
                  <div className="relative w-full sm:w-64">
                    <input
                      type="text"
                      value={treeFilter}
                      onChange={(e) => setTreeFilter(e.target.value)}
                      placeholder="过滤准则分支..."
                      className="w-full pl-7 pr-8 py-1.5 text-[16px] sm:text-xs rounded-lg bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)]"
                    />
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--aurora-fg4)] pointer-events-none">
                      <Icon name="search" size={13} />
                    </span>
                    {treeFilter && (
                      <button
                        type="button"
                        onClick={() => setTreeFilter("")}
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
            {/* Mobile compact single-row 3-column KPI strip inside scroll flow so it scrolls away naturally */}
            <div className="grid grid-cols-3 gap-1.5 lg:hidden">
              <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                <div className="text-sm font-bold text-[#10B981] font-mono tabular-nums leading-tight">{totalLeaves || 0}</div>
                <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">长效准则</div>
              </div>
              <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                <div className="text-sm font-bold text-[#38BDF8] font-mono tabular-nums leading-tight">{nodes.length || stats?.entities || 0}</div>
                <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">星晶 · {edges.length || stats?.relations || 0} 链</div>
              </div>
              <div className="px-2.5 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
                <div className="text-sm font-bold text-[var(--aurora-accent)] font-mono leading-tight">就绪</div>
                <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">梦境蒸馏</div>
              </div>
            </div>

            {/* ── TAB 1: 知识准则树 (Tree View) ── */}
            {activeTab === "tree" && (
              <div className="space-y-2.5 animate-in fade-in">
                {/* Dimension HUD Filter Bar inside scroll flow */}
                <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 text-[11px]">
                  {[
                    { id: null, label: "全部维度", color: "var(--aurora-fg2)" },
                    { id: "project", label: "核心工程", color: "#10b981" },
                    { id: "architecture", label: "架构决策", color: "#38bdf8" },
                    { id: "rules", label: "工程铁律", color: "#f59e0b" },
                    { id: "tools", label: "工具中台", color: "#fb923c" },
                    { id: "preference", label: "偏好习惯", color: "#a855f7" },
                  ].map((dim) => {
                    const selected = selectedDimension === dim.id;
                    return (
                      <button
                        key={dim.id ?? "all"}
                        type="button"
                        onClick={() => setSelectedDimension(selected ? null : dim.id)}
                        style={{
                          borderColor: selected ? dim.color : "var(--aurora-border)",
                          backgroundColor: selected ? `${dim.color}22` : "var(--aurora-surface-solid)",
                        }}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg border font-medium whitespace-nowrap shrink-0 transition-all hover:border-[var(--aurora-border-strong)] cursor-pointer"
                      >
                        <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: dim.color }} />
                        <span style={{ color: selected ? "var(--aurora-fg1)" : "var(--aurora-fg3)" }}>
                          {dim.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {isTreeLoading ? (
                  <div className="space-y-2.5 p-2">
                    {Array.from({ length: 4 }).map((_, idx) => (
                      <div key={idx} className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] space-y-2">
                        <Skeleton width="38%" height={16} />
                        <Skeleton width="88%" height={13} />
                        <Skeleton width="72%" height={13} />
                      </div>
                    ))}
                  </div>
                ) : effectiveTree.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] bg-[var(--aurora-surface-solid)] rounded-2xl border border-[var(--aurora-border)]">
                    未检索到符合条件的准则分支
                  </div>
                ) : (
                  effectiveTree.map((rootNode) => (
                    <div
                      key={rootNode.id}
                      className="rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] overflow-hidden shadow-2xs"
                    >
                      {/* Tree Root Category Bar */}
                      <div
                        onClick={() => togglePath(rootNode.tree_path)}
                        className="px-3 py-2.5 bg-[var(--aurora-chip)]/40 hover:bg-[var(--aurora-chip)] flex items-center justify-between gap-2 cursor-pointer transition-all border-b border-[var(--aurora-border)]/60"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <Icon
                            name={expandedPaths.has(rootNode.tree_path) ? "chevron_down" : "chevron_right"}
                            size={12}
                            className="text-[var(--aurora-fg3)] shrink-0"
                          />
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: CATEGORY_COLORS[rootNode.category] || "#64748B" }}
                          />
                          <span className="text-xs font-bold text-[var(--aurora-fg1)] font-mono truncate">
                            {rootNode.title || rootNode.name}
                          </span>
                          <span className="hidden sm:inline-block text-[11px] px-1.5 py-0.5 rounded-md bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] font-mono truncate max-w-[160px]">
                            {rootNode.tree_path}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="text-[11px] font-mono text-[var(--aurora-fg4)] whitespace-nowrap">
                            {countLeaves(rootNode)} 条准则
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              copyPath(rootNode.tree_path);
                            }}
                            className="p-1.5 rounded-md text-[11px] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] cursor-pointer"
                            aria-label="复制路径"
                          >
                            {copyFeedback === rootNode.tree_path ? "已复制" : <Icon name="copy" size={11} />}
                          </button>
                        </div>
                      </div>

                      {/* Tree Node Children */}
                      {expandedPaths.has(rootNode.tree_path) && rootNode.children && (
                        <div className="p-2 space-y-2">
                          {rootNode.children.map((child) => {
                            // Scenario memories are JSON: show their name, project, mindset and keywords
                            const scenario = parseScenario(child.content);
                            const displayTitle = scenario?.name || child.title || child.name || child.key || "";
                            const showKeyPill = !scenario && Boolean(child.key) && child.key !== displayTitle;
                            return (
                            <div
                              key={child.id}
                              onClick={() => {
                                // Double synergy: jump & focus 3D
                                handleJumpToEntity(child.name || child.key || child.tree_path);
                              }}
                              className="p-2.5 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)]/60 border border-[var(--aurora-border)] cursor-pointer transition-all group flex flex-col gap-1.5 overflow-hidden min-w-0"
                            >
                              <div className="flex items-start justify-between gap-2 min-w-0">
                                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                  <span className="w-1.5 h-1.5 rounded-full bg-[#38BDF8] shrink-0" />
                                  <span className="text-xs font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] transition-colors truncate min-w-0">
                                    {displayTitle}
                                  </span>
                                  {scenario?.project && (
                                    <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] shrink-0 max-w-[110px] truncate">
                                      {scenario.project}
                                    </span>
                                  )}
                                </div>
                                <span className="text-[11px] font-mono text-[var(--aurora-fg4)] group-hover:text-[var(--aurora-accent)] shrink-0 flex items-center gap-0.5 whitespace-nowrap">
                                  <span>对焦星晶</span>
                                  <Icon name="chevron_right" size={10} />
                                </span>
                              </div>
                              {showKeyPill && (
                                <div className="pl-3 min-w-0 max-w-full">
                                  <span className="block max-w-full truncate text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]">
                                    {child.key}
                                  </span>
                                </div>
                              )}

                              {scenario ? (
                                <>
                                  {scenario.mindset && (
                                    <div className="text-[12px] text-[var(--aurora-fg2)] leading-relaxed pl-3 line-clamp-3 min-w-0 break-words">
                                      <MarkdownViewer content={scenario.mindset} compactText />
                                    </div>
                                  )}
                                  {scenario.keywords.length > 0 && (
                                    <div className="flex flex-wrap gap-1 pl-3">
                                      {scenario.keywords.slice(0, 5).map((k, ki) => (
                                        <span key={`${k}-${ki}`} className="text-[11px] px-1.5 py-0.5 rounded-md bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]">
                                          {k}
                                        </span>
                                      ))}
                                      {scenario.keywords.length > 5 && (
                                        <span className="text-[11px] px-1 py-0.5 text-[var(--aurora-fg4)]">+{scenario.keywords.length - 5}</span>
                                      )}
                                    </div>
                                  )}
                                </>
                              ) : child.content && (
                                <div className="text-[12px] text-[var(--aurora-fg2)] leading-relaxed pl-3 line-clamp-3 min-w-0 break-words">
                                  <MarkdownViewer content={child.content} compactText />
                                </div>
                              )}
                            </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {/* ── TAB 2: 实体拓扑与突触详情 (Entity Topology View) ── */}
            {activeTab === "entity" && (
              <div className="space-y-3 animate-in fade-in">
                {selectedEntity ? (
                  <div className="space-y-3">
                    {/* Entity Header Banner */}
                    <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex items-start justify-between gap-3 flex-wrap sm:flex-nowrap shadow-2xs overflow-hidden">
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap min-w-0">
                          <span
                            className="w-3 h-3 rounded-full shadow-xs shrink-0"
                            style={{ backgroundColor: TYPE_COLORS[selectedEntity.type] || "#38BDF8" }}
                          />
                          <h2 className="text-sm font-bold text-[var(--aurora-fg1)] font-mono break-all">
                            {selectedEntity.name}
                          </h2>
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] font-semibold shrink-0">
                            {selectedEntity.type}
                          </span>
                        </div>
                        <div className="text-xs text-[var(--aurora-fg2)] leading-relaxed">
                          {selectedEntity.summary ? (
                            <MarkdownViewer content={selectedEntity.summary} compactText />
                          ) : (
                            "暂无摘要，已建立跨终端记忆索引"
                          )}
                        </div>
                      </div>
                      <button
                        onClick={() => handleSelectNode(null)}
                        className="text-xs text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] flex items-center gap-1 shrink-0"
                      >
                        <Icon name="close" size={11} />
                        <span>返回实体列表</span>
                      </button>
                    </div>

                    {/* Relations Grid: Outgoing & Incoming Synapses */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                      {/* Outgoing Relations */}
                      <div className="p-3 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2">
                        <div className="flex items-center justify-between text-xs font-bold text-[var(--aurora-fg2)]">
                          <span>指向关联 (Outgoing)</span>
                          <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                            {selectedEntity.outgoing_relations.length} 个关联
                          </span>
                        </div>
                        {selectedEntity.outgoing_relations.length === 0 ? (
                          <div className="text-[11px] text-[var(--aurora-fg4)] py-2 text-center">暂无</div>
                        ) : (
                          <div className="space-y-1.5">
                            {selectedEntity.outgoing_relations.map((rel, idx) => (
                              <div
                                key={idx}
                                onClick={() => handleJumpToEntity(rel.target_name)}
                                className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-all flex items-center justify-between gap-2 text-xs group"
                              >
                                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                  <span className="text-[10px] font-mono text-[var(--aurora-accent)] shrink-0">
                                    --[{rel.relation}]--&gt;
                                  </span>
                                  <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                                    {rel.target_name}
                                  </span>
                                </div>
                                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg4)] shrink-0">
                                  {rel.target_type}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Incoming Relations */}
                      <div className="p-3 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2">
                        <div className="flex items-center justify-between text-xs font-bold text-[var(--aurora-fg2)]">
                          <span>被指关联 (Incoming)</span>
                          <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                            {selectedEntity.incoming_relations.length} 个关联
                          </span>
                        </div>
                        {selectedEntity.incoming_relations.length === 0 ? (
                          <div className="text-[11px] text-[var(--aurora-fg4)] py-2 text-center">暂无</div>
                        ) : (
                          <div className="space-y-1.5">
                            {selectedEntity.incoming_relations.map((rel, idx) => (
                              <div
                                key={idx}
                                onClick={() => handleJumpToEntity(rel.source_name)}
                                className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-all flex items-center justify-between gap-2 text-xs group"
                              >
                                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                  <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                                    {rel.source_name}
                                  </span>
                                  <span className="text-[10px] font-mono text-[var(--aurora-accent)] shrink-0">
                                    --[{rel.relation}]--&gt;
                                  </span>
                                </div>
                                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg4)] shrink-0">
                                  {rel.source_type}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Observations Timeline */}
                    <div className="p-3.5 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2.5">
                      <div className="flex items-center justify-between text-xs font-bold text-[var(--aurora-fg1)]">
                        <div className="flex items-center gap-1.5">
                          <Icon name="clock" size={12} className="text-[var(--aurora-accent)]" />
                          <span>历史会话真实观察记录 (Observations)</span>
                        </div>
                        <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                          {selectedEntity.observations.length} 条
                        </span>
                      </div>
                      {selectedEntity.observations.length === 0 ? (
                        <div className="text-[11px] text-[var(--aurora-fg4)] py-3 text-center">
                          暂无底层观察沉淀，该实体由系统规则或准则定义派生
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {selectedEntity.observations.map((obs, i) => (
                            <div
                              key={i}
                              className="p-2.5 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-xs text-[var(--aurora-fg2)] leading-relaxed space-y-1"
                            >
                              <MarkdownViewer content={obs.content} compactText />
                              {obs.observed_at && (
                                <div className="text-[11px] font-mono text-[var(--aurora-fg4)] text-right">
                                  {new Date(obs.observed_at).toLocaleString()}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  /* When no entity selected: show all entities grid for quick selection */
                  <div className="space-y-3">
                    <div className="p-3 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--aurora-fg2)] font-medium">
                          知识图谱实体星阵（点击对焦 3D 认知星晶）
                        </span>
                        <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                          显示 {filteredEntityNodes.length} / 共 {nodes.length} 个
                        </span>
                      </div>

                      {/* Instant Entity Search Input */}
                      <div className="relative flex items-center">
                        <input
                          type="text"
                          value={entitySearchQuery}
                          onChange={(e) => {
                            setEntitySearchQuery(e.target.value);
                            setEntityVisibleCount(60);
                          }}
                          placeholder="搜索实体名称、类型或摘要..."
                          className="w-full bg-[var(--aurora-surface)] border border-[var(--aurora-border)] rounded-xl py-1.5 pl-8 pr-8 text-[16px] sm:text-xs text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)] transition-all"
                        />
                        <span className="absolute left-2.5 text-[var(--aurora-fg4)] pointer-events-none">
                          <Icon name="search" size={12} />
                        </span>
                        {entitySearchQuery && (
                          <button
                            onClick={() => setEntitySearchQuery("")}
                            className="absolute right-2 text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] p-0.5"
                          >
                            <Icon name="close" size={10} />
                          </button>
                        )}
                      </div>

                      {/* Entity Type Filter Chips */}
                      <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar text-[11px]">
                        {[
                          { id: "", label: "全部" },
                          { id: "project", label: "项目" },
                          { id: "tool", label: "工具" },
                          { id: "concept", label: "概念" },
                          { id: "technology", label: "技术" },
                          { id: "person", label: "人物" },
                        ].map((chip) => {
                          const isActive = filterType === chip.id;
                          return (
                            <button
                              key={chip.id}
                              onClick={() => setFilterType(chip.id)}
                              className={`px-2 py-0.5 rounded-full font-mono transition-all shrink-0 border ${
                                isActive
                                  ? "bg-[var(--aurora-accent)]/20 text-[var(--aurora-accent)] border-[var(--aurora-accent)]/40 font-semibold"
                                  : "bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border-transparent hover:text-[var(--aurora-fg1)]"
                              }`}
                            >
                              {chip.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {filteredEntityNodes.length === 0 ? (
                      <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
                        未找到与 “{entitySearchQuery || filterType}” 匹配的实体星晶
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 lg:max-h-[520px] lg:overflow-y-auto lg:pr-1">
                          {visibleEntityNodes.map((node) => (
                            <div
                              key={node.id}
                              onClick={() => handleSelectNode(node)}
                              className="p-2.5 rounded-xl bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] cursor-pointer transition-all flex flex-col justify-between gap-1 group"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 truncate">
                                  <span
                                    className="w-2 h-2 rounded-full shrink-0"
                                    style={{ backgroundColor: TYPE_COLORS[node.type] || "#38BDF8" }}
                                  />
                                  <span className="text-xs font-bold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                                    {node.name}
                                  </span>
                                </div>
                                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] shrink-0">
                                  {node.type}
                                </span>
                              </div>
                              {node.summary && (
                                <p className="text-[11.5px] text-[var(--aurora-fg3)] line-clamp-1 leading-normal">
                                  {node.summary.replace(/[#*`>_~[\]]+/g, "")}
                                </p>
                              )}
                            </div>
                          ))}
                        </div>
                        {filteredEntityNodes.length > entityVisibleCount && (
                          <div className="text-center pt-1">
                            <button
                              type="button"
                              onClick={() => setEntityVisibleCount((c) => c + 60)}
                              className="px-3.5 py-1.5 rounded-lg border border-dashed border-[var(--aurora-border)] text-xs text-[var(--aurora-fg2)] hover:border-[var(--aurora-accent)] hover:text-[var(--aurora-accent)] transition-colors cursor-pointer"
                            >
                              显示更多（已加载 {entityVisibleCount} / {filteredEntityNodes.length} 个实体）
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ── TAB 3: 梦境夜间提炼 (Dreaming Panel) ── */}
            {activeTab === "dreaming" && (
              <div className="space-y-3 animate-in fade-in">
                <div className="p-3 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Icon name="moon" size={15} />
                    <div>
                      <div className="text-xs font-bold text-[var(--aurora-fg1)]">
                        记忆梦境提炼 · 深度自进化
                      </div>
                      <div className="text-[10px] text-[var(--aurora-fg4)]">
                        触发时左翼 3D 星云将同步呈现金色引力坍缩与超新星聚变
                      </div>
                    </div>
                  </div>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-[#A855F7]/15 text-[#A855F7] font-bold">
                    主动唤醒
                  </span>
                </div>
                <DreamingPanel onDreamingChange={(active) => setDreamingActive(active)} />
              </div>
            )}

            {/* ── TAB 4: 向量检索 (Search View) ── */}
            {activeTab === "search" && (
              <div className="space-y-3 animate-in fade-in">
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && handleSearch()}
                      placeholder="输入关键词或自然语言语义检索记忆准则与实体..."
                      className="w-full pl-8 pr-3 py-2 text-[16px] sm:text-xs rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)]"
                    />
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--aurora-fg4)]">
                      <Icon name="search" size={13} />
                    </span>
                  </div>
                  <Btn size="sm" onClick={handleSearch} disabled={isSearching || !searchQuery.trim()}>
                    {isSearching ? "检索中..." : "检索"}
                  </Btn>
                </div>

                {searchResults.length > 0 ? (
                  <div className="space-y-2">
                    <div className="text-[11px] font-mono text-[var(--aurora-fg4)]">
                      检索到 {searchResults.length} 条相关记忆实体：
                    </div>
                    {searchResults.map((r, i) => (
                      <div
                        key={i}
                        onClick={() => handleJumpToEntity(r.name)}
                        className="p-3 rounded-xl bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-all space-y-1 group"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)]">
                            {r.name}
                          </span>
                          <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]">
                            {r.entity_type || r.type || "entity"}
                          </span>
                        </div>
                        {r.summary && (
                          <div className="text-[11.5px] text-[var(--aurora-fg2)] leading-relaxed">
                            <MarkdownViewer content={r.summary} compactText />
                          </div>
                        )}
                        {r.content && (
                          <div className="text-[11.5px] text-[var(--aurora-fg3)] leading-relaxed bg-[var(--aurora-surface)] p-2 rounded-lg">
                            <MarkdownViewer content={r.content} compactText />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] bg-[var(--aurora-surface-solid)] rounded-2xl border border-[var(--aurora-border)]">
                    输入关键字后回车即可在数万条向量化记忆中精准检索
                  </div>
                )}
              </div>
            )}

            {/* ── TAB 5: MEMORY.md 全文原件 (Markdown View) ── */}
            {activeTab === "markdown" && (
              <div className="space-y-3 animate-in fade-in">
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
                      navigator.clipboard.writeText(markdownContent);
                      setNotice("已复制 MEMORY.md 全文到剪贴板");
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

        {/* 当处于全屏铺满模式时，桌面端右侧边缘浮动的展开业务中枢悬浮岛（手机端用 3D 顶栏「准则库」按钮，不遮挡 3D 画面） */}
        {isPanelCollapsed && (
          <button
            type="button"
            onClick={() => setIsPanelCollapsed(false)}
            className="hidden lg:flex absolute right-4 top-1/2 -translate-y-1/2 z-30 px-3.5 py-2 rounded-2xl bg-[var(--aurora-surface-solid)]/95 hover:bg-[var(--aurora-surface-solid)] backdrop-blur-xl border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] shadow-xl transition-all items-center gap-2 group text-xs font-mono animate-in slide-in-from-right duration-300 hover:scale-105 cursor-pointer"
            aria-label="展开右侧知识准则中枢"
          >
            <Icon name="chevron_left" size={14} className="text-[#38BDF8] group-hover:-translate-x-0.5 transition-transform" />
            <span className="font-semibold tracking-wide">展开控制台</span>
          </button>
        )}
      </div>

      <ShareModal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        kind="memory"
        targetId="all"
        title="分享知识图谱"
      />
    </div>
  );
}
