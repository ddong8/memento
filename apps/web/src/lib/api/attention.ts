import { apiFetch } from "./http";

export type AttentionItemKind =
  | "waiting_input"
  | "interrupted_task"
  | "pr_attention"
  | "plan_attention"
  | (string & {});

export type AttentionSeverity = "urgent" | "warn" | "info";

export interface AttentionItem {
  key: string;
  kind: AttentionItemKind;
  severity: AttentionSeverity;
  title: string;
  summary?: string | null;
  href: string;
  device_id?: string | null;
  device_name?: string | null;
  conversation_id?: string | null;
  task_id?: string | null;
  pr_number?: number | null;
  pr_url?: string | null;
  plan_id?: string | null;
  action_label?: string | null;
  occurred_at?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  meta?: Record<string, unknown>;
}

export interface AttentionFeedResponse {
  items: AttentionItem[];
  total?: number;
  counts?: Record<string, number>;
  generated_at?: string;
}

export function getAttentionFeed(): Promise<AttentionFeedResponse> {
  return apiFetch<AttentionFeedResponse>("/api/inbox/attention", {
    skipCache: true,
  });
}

export function dismissAttentionItem(key: string): Promise<{ ok: boolean; key?: string }> {
  return apiFetch<{ ok: boolean; key?: string }>("/api/inbox/attention/dismiss", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
    skipCache: true,
  });
}

export function restoreAttentionItem(key: string): Promise<{ ok: boolean; key?: string }> {
  return apiFetch<{ ok: boolean; key?: string }>("/api/inbox/attention/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
    skipCache: true,
  });
}

export const attentionApi = {
  getAttentionFeed,
  dismissAttentionItem,
  restoreAttentionItem,
};
