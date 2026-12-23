import { logWebDiag } from "@/lib/diag-log";
import type { SharedAttachment } from "@/lib/share-export";

export interface ShareMeta {
  kind: "timeline" | "daily" | "memory" | "conversation";
  target_id: string;
  title: string | null;
  owner_name: string;
  expires_at: string | null;
  created_at: string;
  view_count: number;
  directed: boolean;
}

export interface SharedTurn {
  role: string;
  content: string;
  images?: string[];
  attachments?: SharedAttachment[];
  thinking?: string | null;
  toolCalls?: Array<{
    name?: string;
    args?: unknown;
    result?: unknown;
  }>;
  sources?: unknown[];
  created_at?: string | null;
}

export interface SharedConversationItem {
  id: string;
  title: string;
  type: "ask" | "collected";
  tool_id?: string;
  created_at: string | null;
  updated_at?: string | null;
  message_count?: number;
  is_partial?: boolean;
  total_original_messages?: number;
  turns: SharedTurn[];
}

export interface ConversationShareData {
  total_conversations: number;
  conversations: SharedConversationItem[];
}

export interface SessionMessage {
  role: string;
  content: string;
  thinking?: string | null;
  tool_name?: string;
  tool_input?: string;
  timestamp?: string | null;
}

export interface SessionArtifact {
  id: string;
  title: string;
  doc_type: string;
  content: string | null;
}

export interface Session {
  session_id: string;
  title: string;
  conversation_id: string;
  timestamp: string;
  message_count: number;
  messages: SessionMessage[];
  artifacts: SessionArtifact[];
  truncated?: boolean;
}

export interface TimelineData {
  project: { id: string; title: string; source_path: string };
  total_sessions: number;
  sessions: Session[];
}

export interface DailyConv {
  id: string;
  tool_id: string;
  title: string;
  user_messages: number;
  assistant_messages: number;
}

export interface DailyData {
  date: string;
  total_messages: number;
  overview: {
    conversations: DailyConv[];
    tool_stats: Record<string, number>;
  };
  summaries: Array<{
    id: string;
    tool_id: string | null;
    title: string;
    summary: string;
  }>;
}

export interface MemoryNode {
  id: string;
  name: string;
  type: string;
  summary: string | null;
}

export interface MemoryEdge {
  source: string;
  target: string;
  type: string;
  strength: number;
}

export interface MemoryData {
  nodes: MemoryNode[];
  edges: MemoryEdge[];
  total_entities: number;
  total_relations: number;
}

export type ShareData =
  | { kind: "timeline"; data: TimelineData }
  | { kind: "daily"; data: DailyData }
  | { kind: "memory"; data: MemoryData }
  | { kind: "conversation"; data: ConversationShareData };

export type ShareErrState =
  | "not_found"
  | "expired"
  | "revoked"
  | "load_failed"
  | "login_required"
  | "forbidden"
  | null;

export function shareFetch(url: string, init?: RequestInit): Promise<Response> {
  // Plain fetch + bearer if available. Bypasses authFetch's auto-redirect on
  // 401 so /s/<token> renders its own sign-in card preserving the return path.
  const headers: Record<string, string> = {
    ...(init?.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : Array.isArray(init?.headers)
        ? Object.fromEntries(init.headers)
        : (init?.headers as Record<string, string> | undefined)),
  };
  if (typeof window !== "undefined") {
    try {
      const token = localStorage.getItem("dr_token");
      if (token && !headers["Authorization"]) headers["Authorization"] = `Bearer ${token}`;
    } catch (err) {
      logWebDiag("share.read_auth_token_failed", err);
    }
  }
  return fetch(url, { ...init, headers });
}

export async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      logWebDiag("share.clipboard_write_fallback", err);
    }
  }
  if (typeof document !== "undefined") {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "fixed";
      el.style.left = "-9999px";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      return ok;
    } catch (err) {
      logWebDiag("share.exec_command_copy_failed", err);
      return false;
    }
  }
  return false;
}

export function formatDateReadable(iso: string | null | undefined, locale: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
  } catch (err) {
    logWebDiag("share.format_date_failed", err, { iso, locale });
    return "";
  }
}

export function formatTimeReadable(iso: string | null | undefined, locale: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  } catch (err) {
    logWebDiag("share.format_time_failed", err, { iso, locale });
    return "";
  }
}
