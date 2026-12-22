/**
 * Lightweight stub replacing Mermaid's optional ELK (~1.45 MB) and Cytoscape (~630+ KB)
 * layout packages. MermaidBlock normalizes `layout: elk` / `cose-bilkent` directives to
 * the built-in `dagre` layout before rendering, so these heavy engines are never loaded.
 */
interface StubLayoutEngine {
  (...args: unknown[]): never;
  new (...args: unknown[]): { layout: () => Promise<never> };
  use: (...args: unknown[]) => void;
}

function EmptyMermaidLayout(this: unknown): never {
  throw new Error("Optional Mermaid layout engine (elkjs/cytoscape) is disabled; using dagre fallback.");
}

EmptyMermaidLayout.use = () => {};

const stub = EmptyMermaidLayout as unknown as StubLayoutEngine;

export const layouts: unknown[] = [];
export default stub;
