"use client";

import { authFetch, getApiBase } from "@/lib/api-client";
import { desktop } from "@/lib/desktop";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

/**
 * Another site's document as text. The desktop app reads it in its main process (no CORS); a browser
 * asks the site itself, without credentials, and when the site doesn't allow that (most don't send
 * CORS headers) the server fetches it.
 */
export async function fetchExternalText(url: string): Promise<string> {
  const d = desktop() as { fetchText?: (u: string) => Promise<{ content?: string; error?: string }> } | null;
  if (d && typeof d.fetchText === "function") {
    try {
      const r = await d.fetchText(url);
      if (typeof r?.content === "string") return r.content;
    } catch (err) {
      logWebDiagIfUnexpected("doc-fetch:fetchExternalText", err);
    }
  }
  try {
    const res = await fetch(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (res.ok) return await res.text();
  } catch (err) {
    logWebDiagIfUnexpected("doc-fetch:fetchExternalText:L24", err);
  }
  const res = await authFetch(`${getApiBase()}/api/documents/proxy-fetch?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    let detail = "";
    try {
      detail = ((await res.json()) as { detail?: string }).detail || "";
    } catch (err) {
      logWebDiagIfUnexpected("doc-fetch:fetchExternalText:L32", err);
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  const data = (await res.json()) as { content?: string };
  if (typeof data.content !== "string") throw new Error("文档内容为空");
  return data.content;
}
