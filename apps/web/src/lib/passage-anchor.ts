import { logWebDiagIfUnexpected } from "@/lib/diag-log";
// A per-tab pointer keeps excerpts out of URLs, history and access logs.
export function rememberPassage(hit: { id: string; snippet: string; synced_at?: string }) {
  try {
    sessionStorage.setItem("memento.passage", JSON.stringify({
      id: hit.id, synced: hit.synced_at, text: hit.snippet.split("\n\n...\n\n")[0].slice(0, 3000),
    }));
  } catch (err) { logWebDiagIfUnexpected("passage-anchor:rememberPassage", err); }
}

export function uniqueMatch(text: string, excerpt: string): [number, number] | undefined {
  const clean = excerpt.trim();
  if (!clean) return;
  // Raw configuration, rendered Markdown and indexed chat passages differ in markup.
  // Only select a unique exact span. Never guess between repeated sentences.
  for (const part of [clean, ...clean.split(/[\n*_\x60#|]+/).map(s => s.trim()).filter(s => s.length >= 12)
    .sort((a,b) => b.length-a.length).slice(0, 8)]) {
    const start = text.indexOf(part);
    if (start >= 0 && text.indexOf(part, start + 1) === -1) return [start, start + part.length];
  }
}

export function locatePassage(root: HTMLElement, id: string, synced: string) {
  try {
    const hit = JSON.parse(sessionStorage.getItem("memento.passage") || "null");
    if (hit?.id !== id || (hit.synced && hit.synced !== synced)) return;
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    const match = uniqueMatch(nodes.map(n => n.data).join(""), hit.text);
    if (!match) return;
    const range = document.createRange();
    let offset = 0;
    for (const node of nodes) {
      const end = offset + node.length;
      if (offset <= match[0] && match[0] < end) range.setStart(node, match[0] - offset);
      if (offset < match[1] && match[1] <= end) {
        range.setEnd(node, match[1] - offset);
        return range;
      }
      offset = end;
    }
  } catch (err) { logWebDiagIfUnexpected("passage-anchor:locatePassage", err, undefined, { ignoreSyntaxError: true }); }
}
