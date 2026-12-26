export interface MemoryStats {
  entities: number;
  relations: number;
  observations: number;
  embeddings: number;
  entity_types: Record<string, number>;
}

export interface MemoryTreeNode {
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

export type MemoryWingTab = "tree" | "entity" | "dreaming" | "search" | "markdown";

export const TYPE_COLORS: Record<string, string> = {
  project: "#007D4F",
  technology: "#0071E3",
  concept: "#0D9488",
  tool: "#AD5200",
  rule: "#D70015",
  person: "#0071A4",
  default: "#6E6E73",
};

export const CATEGORY_COLORS: Record<string, string> = {
  project: "#007D4F",
  architecture: "#0071E3",
  rule: "#D70015",
  rules: "#D70015",
  tools: "#AD5200",
  tool: "#AD5200",
  preference: "#E14B5A",
  general: "#6E6E73",
};

/** Lightweight structural equality check for core memory trees (avoids JSON.stringify allocations). */
export function areMemoryTreesEqual(
  a: readonly MemoryTreeNode[],
  b: readonly MemoryTreeNode[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.title !== y.title ||
      x.category !== y.category ||
      x.tree_path !== y.tree_path ||
      x.is_folder !== y.is_folder ||
      x.key !== y.key ||
      x.content !== y.content ||
      x.confidence !== y.confidence ||
      x.source !== y.source
    ) {
      return false;
    }
    const xc = x.children ?? [];
    const yc = y.children ?? [];
    if (!areMemoryTreesEqual(xc, yc)) return false;
  }
  return true;
}

export function filterMemoryTree(treeNodes: MemoryTreeNode[], q: string): MemoryTreeNode[] {
  if (!q) return treeNodes;
  const query = q.toLowerCase().trim();
  const result: MemoryTreeNode[] = [];

  for (const node of treeNodes) {
    const name = (node.name || "").toLowerCase();
    const title = (node.title || "").toLowerCase();
    const key = (node.key || "").toLowerCase();
    const content = (node.content || "").toLowerCase();
    const treePath = (node.tree_path || "").toLowerCase();

    const selfMatches =
      name.includes(query) ||
      title.includes(query) ||
      key.includes(query) ||
      content.includes(query) ||
      treePath.includes(query);

    if (node.is_folder) {
      const filteredChildren = filterMemoryTree(node.children || [], q);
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
}

export function countMemoryTreeLeaves(node: MemoryTreeNode): number {
  if (!node.is_folder) return 1;
  let sum = 0;
  for (const c of node.children || []) {
    sum += countMemoryTreeLeaves(c);
  }
  return sum;
}
