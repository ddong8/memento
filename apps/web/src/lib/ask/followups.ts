import { stripHallucinatedSystemMessages, type ChatAttachment, type Turn } from "./turns";

/**
 * A message the user sent while a reply was still running. "sent": the running agent took it and reads it
 * at its next step; "queued": nothing running could take it (no agent task yet, an agent that doesn't read
 * input mid-run, or it came too late), so it goes out as the next message once this reply ends.
 */
export interface FollowUp {
  id: string;
  text: string;
  /** When it was typed (ms): queued ones go out in this order. */
  at: number;
  /** Pasted/attached images: steered mid-run when supported, or preserved on fallback to the next message. */
  images?: string[];
  /** Uploaded files attached to it: steered mid-run when supported, or preserved for the next message. */
  attachments?: ChatAttachment[];
  status: "sending" | "sent" | "queued";
  /**
   * The server keeps it (POST …/followups, or the device reported it late / unsupported): it comes back
   * from there when the reply ends, so a page closed or put in the background meanwhile doesn't lose it.
   */
  held?: boolean;
}

/** A follow-up the server kept for the conversation's next message. */
export interface HeldFollowUp {
  text: string;
  /** Seconds since the epoch, as the server stores it. */
  at?: number;
}

const TERMINAL = new Set(["succeeded", "failed", "timeout", "cancelled"]);

/**
 * The device task of the running reply that can take a follow-up: an agent (not a shell command) still
 * running in the last assistant turn. The latest one when the reply started several.
 */
export function steerableTaskId(turns: readonly Turn[]): string | null {
  const last = turns[turns.length - 1];
  if (last?.role !== "assistant") return null;
  const calls = last.toolCalls ?? [];
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i];
    const r = c.result;
    if (!r?.task_id || (r.status && TERMINAL.has(r.status))) continue;
    const action = r.action || (c.args?.action as string | undefined);
    const binary = String((c.args?.binary as string | undefined) || "");
    if (action === "agent" || (action !== "shell" && binary)) return r.task_id;
  }
  return null;
}

/** Readable placeholder label when a mid-run follow-up carries only images or file attachments. */
export function formatMediaFollowUpPlaceholder(
  imageCount: number,
  attachments: ReadonlyArray<{ name?: string }> = [],
): string {
  return [
    imageCount ? (imageCount > 1 ? `[图片 ×${imageCount}]` : "[图片]") : "",
    attachments.length
      ? attachments.length > 1
        ? `[附件 ×${attachments.length}]`
        : `[附件: ${attachments[0]?.name || "文件"}]`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The next message once the reply ended: what this page still holds itself (queued, not kept by the
 * server) and what the server kept, in the order typed, one block each; the same text only once.
 * Any queued images/attachments stay attached even if the server also held the text portion.
 */
export function nextMessage(
  local: readonly FollowUp[],
  held: readonly HeldFollowUp[],
): { text: string; images: string[]; attachments?: ChatAttachment[] } {
  const queued = local.filter((f) => f.status === "queued");
  const own = queued.filter((f) => !f.held);
  const items = [
    ...own.map((f) => ({ text: String(f.text ?? "").trim(), at: f.at })),
    ...held.map((h) => ({ text: String(h.text ?? "").trim(), at: (h.at ?? 0) * 1000 })),
  ].sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const { text } of items) {
    if (!text || seen.has(text)) continue;
    seen.add(text);
    texts.push(text);
  }
  const attachments = queued.flatMap((f) => f.attachments ?? []);
  return {
    text: texts.join("\n\n"),
    images: queued.flatMap((f) => f.images ?? []),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/**
 * After the agent reported a follow-up as late or unsupported: the earliest one already sent with that
 * text is queued again. The server kept it when the device reported it, so it's marked held.
 */
export function requeue(items: readonly FollowUp[], text: string): FollowUp[] {
  const target = String(text ?? "").trim();
  let i = items.findIndex((f) => f.status !== "queued" && String(f.text ?? "").trim() === target);
  if (i < 0 && !target) {
    i = items.findIndex(
      (f) =>
        f.status !== "queued" &&
        Boolean((f.images && f.images.length > 0) || (f.attachments && f.attachments.length > 0)),
    );
  }
  if (i < 0) return items as FollowUp[];
  return items.map((f, k) => (k === i ? { ...f, status: "queued", held: true } : f));
}

export type PendingFollowUpInput =
  | string
  | {
      text: string;
      at?: number | string;
      images?: string[];
      attachments?: ChatAttachment[];
    };

/** Returns true when `text` is empty or just the synthetic placeholder for the media already rendered visually. */
export function isRedundantMediaFollowUpText(
  text: string,
  images?: readonly string[],
  attachments?: readonly ChatAttachment[],
): boolean {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return true;
  const imgCount = images?.length ?? 0;
  const attCount = attachments?.length ?? 0;
  if (imgCount === 0 && attCount === 0) return false;
  return trimmed === formatMediaFollowUpPlaceholder(imgCount, attachments ?? []);
}

function normalizeSteerImages(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out = raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

function normalizeSteerAttachments(raw: unknown): ChatAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ChatAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Partial<ChatAttachment>;
    if (typeof rec.url !== "string" || !rec.url.trim()) continue;
    out.push({
      id: typeof rec.id === "string" && rec.id ? rec.id : `att-${out.length + 1}`,
      name: typeof rec.name === "string" && rec.name ? rec.name : "文件",
      mime: typeof rec.mime === "string" ? rec.mime : "",
      size: typeof rec.size === "number" && Number.isFinite(rec.size) ? rec.size : 0,
      kind: rec.kind ?? "file",
      url: rec.url,
      ...(typeof rec.local_path === "string" ? { local_path: rec.local_path } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * What the user added while this reply ran and the agent took: the device reports each as a steer event
 * ("sent") in the task's events, saved with the turn. Then `pending` (delivered by the server, the event not
 * in yet), each text once, in order.
 */
export function deliveredFollowUps(
  turn: Turn | null | undefined,
  pending: readonly PendingFollowUpInput[] = [],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (t: unknown) => {
    const text = String(t ?? "").trim();
    if (text && !seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  };
  for (const c of turn?.toolCalls ?? []) {
    for (const e of (c.result?.events ?? []) as Array<{
      kind?: string;
      status?: string;
      text?: unknown;
      images?: unknown;
      attachments?: unknown;
    }>) {
      if (e?.kind === "steer" && e.status === "sent") {
        const text =
          String(e.text ?? "").trim() ||
          formatMediaFollowUpPlaceholder(
            Array.isArray(e.images) ? e.images.length : 0,
            Array.isArray(e.attachments) ? (e.attachments as Array<{ name?: string }>) : [],
          );
        add(text);
      }
    }
  }
  for (const item of pending) {
    if (typeof item === "string") {
      add(item);
    } else if (item && typeof item === "object") {
      const text =
        String(item.text ?? "").trim() ||
        formatMediaFollowUpPlaceholder(item.images?.length ?? 0, item.attachments ?? []);
      add(text);
    }
  }
  return out;
}

export interface DeliveredFollowUpEntry {
  text: string;
  at?: string;
  role: "followup" | "answer";
  images?: string[];
  attachments?: ChatAttachment[];
}

export type ReplySegment =
  | { kind: "markdown"; text: string }
  | {
      kind: "followup";
      text: string;
      at?: string;
      role: "followup" | "answer";
      images?: string[];
      attachments?: ChatAttachment[];
    };

/**
 * Delivered mid-run follow-ups with timestamps and media preserved from task `steer` events.
 * Keeps repeated identical follow-ups if they came from distinct steer events (different `at`),
 * backfills optimistic media onto matching text-only steer events if needed, and appends
 * `fallbackItems` not yet present in the recorded steer events.
 */
export function deliveredFollowUpEntries(
  turn: Turn | null | undefined,
  fallbackItems: readonly PendingFollowUpInput[] = [],
): DeliveredFollowUpEntry[] {
  const out: DeliveredFollowUpEntry[] = [];
  const seenEventKeys = new Set<string>();
  const seenTexts = new Set<string>();
  for (const c of turn?.toolCalls ?? []) {
    for (const e of (c.result?.events ?? []) as Array<{
      kind?: string;
      status?: string;
      text?: unknown;
      at?: unknown;
      images?: unknown;
      attachments?: unknown;
    }>) {
      if (e?.kind !== "steer" || e.status !== "sent") continue;
      const images = normalizeSteerImages(e.images);
      const attachments = normalizeSteerAttachments(e.attachments);
      const text =
        String(e.text ?? "").trim() ||
        formatMediaFollowUpPlaceholder(images?.length ?? 0, attachments ?? []);
      if (!text) continue;
      const at = typeof e.at === "string" && e.at.trim() ? e.at.trim() : undefined;
      const key = `${at ?? ""}\0${text}`;
      if (seenEventKeys.has(key)) continue;
      seenEventKeys.add(key);
      seenTexts.add(text);
      out.push({
        text,
        at,
        role: "followup",
        ...(images ? { images } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }
  }
  const backfilledIndices = new Set<number>();
  for (const raw of fallbackItems) {
    const isObj = typeof raw === "object" && raw !== null;
    const images = isObj ? normalizeSteerImages(raw.images) : undefined;
    const attachments = isObj ? normalizeSteerAttachments(raw.attachments) : undefined;
    const rawText = isObj ? raw.text : raw;
    const text =
      String(rawText ?? "").trim() ||
      formatMediaFollowUpPlaceholder(images?.length ?? 0, attachments ?? []);
    if (!text) continue;

    if (seenTexts.has(text)) {
      // Backfill optimistic media if the live steer event arrived without images/attachments
      if (images || attachments) {
        const targetIdx = out.findIndex(
          (entry, idx) =>
            !backfilledIndices.has(idx) &&
            entry.text === text &&
            (!entry.images?.length && !entry.attachments?.length),
        );
        if (targetIdx >= 0) {
          backfilledIndices.add(targetIdx);
          const prev = out[targetIdx]!;
          out[targetIdx] = {
            ...prev,
            ...(images ? { images } : {}),
            ...(attachments ? { attachments } : {}),
          };
        }
      }
      continue;
    }

    seenTexts.add(text);
    const rawAt = isObj ? raw.at : undefined;
    const at =
      typeof rawAt === "string" && rawAt.trim()
        ? rawAt.trim()
        : typeof rawAt === "number" && Number.isFinite(rawAt) && rawAt > 0
          ? new Date(rawAt).toISOString()
          : undefined;
    out.push({
      text,
      ...(at ? { at } : {}),
      role: "followup",
      ...(images ? { images } : {}),
      ...(attachments ? { attachments } : {}),
    });
  }
  return out;
}

/**
 * Interactive question answers recorded in task events, used only to label matching inline `[输入]` echoes
 * as answers (`回复`) rather than follow-ups (`追问`), without duplicating them at the bottom of the turn.
 */
export function answeredQuestionEntries(turn: Turn | null | undefined): DeliveredFollowUpEntry[] {
  const out: DeliveredFollowUpEntry[] = [];
  const seen = new Set<string>();
  for (const c of turn?.toolCalls ?? []) {
    for (const e of (c.result?.events ?? []) as Array<{ kind?: string; status?: string; answer?: unknown; at?: unknown }>) {
      if (e?.kind !== "question" || e.status !== "answered") continue;
      const text = String(e.answer ?? "").trim();
      if (!text) continue;
      const at = typeof e.at === "string" && e.at.trim() ? e.at.trim() : undefined;
      const key = `${at ?? ""}\0${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text, at, role: "answer" });
    }
  }
  return out;
}

const ECHO_LINE_RE = /^[ \t]*\[输入\][ \t]?(.*)$/;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function normalizeLineText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

/**
 * Splits an assistant turn's Markdown content on daemon-injected `[输入] <text>` echo markers into
 * chronological Markdown + inline follow-up segments, returning any follow-ups that were NOT matched
 * inline in `trailingFollowUps` so nothing is duplicated or lost.
 */
export function splitReplyWithFollowUps(
  content: string,
  followUps: readonly DeliveredFollowUpEntry[],
  answeredQuestions: readonly DeliveredFollowUpEntry[] = [],
): { segments: ReplySegment[]; trailingFollowUps: DeliveredFollowUpEntry[] } {
  const normalized = content ? content.replace(/\r\n?/g, "\n") : "";
  if (!normalized || !normalized.includes("[输入]")) {
    return {
      segments: normalized.trim() ? [{ kind: "markdown", text: normalized }] : [],
      trailingFollowUps: [...followUps],
    };
  }

  interface Candidate {
    entry: DeliveredFollowUpEntry;
    lines: string[];
    norm: string;
    followUpIndex: number; // >= 0 for followUps, -1 for answeredQuestions
  }

  const candidates: Candidate[] = [];
  followUps.forEach((entry, idx) => {
    const norm = normalizeLineText(entry.text);
    if (!norm) return;
    candidates.push({ entry, lines: norm.split("\n"), norm, followUpIndex: idx });
  });
  answeredQuestions.forEach((entry) => {
    const norm = normalizeLineText(entry.text);
    if (!norm) return;
    candidates.push({ entry, lines: norm.split("\n"), norm, followUpIndex: -1 });
  });

  const usedCandidateIndices = new Set<number>();
  const matchedFollowUpIndices = new Set<number>();
  const lines = normalized.split("\n");
  const segments: ReplySegment[] = [];
  let mdLines: string[] = [];

  const flushMarkdown = () => {
    // Trim leading/trailing pure blank lines introduced around [输入] echo boundaries
    let start = 0;
    let end = mdLines.length;
    while (start < end && mdLines[start]!.trim() === "") start++;
    while (end > start && mdLines[end - 1]!.trim() === "") end--;
    if (start < end) {
      segments.push({ kind: "markdown", text: mdLines.slice(start, end).join("\n") });
    }
    mdLines = [];
  };

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fenceChar) {
      mdLines.push(line);
      const closeRe = fenceChar === "`"
        ? new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`)
        : new RegExp(`^[ \\t]{0,3}~{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      fenceChar = marker[0] as "`" | "~";
      fenceLen = marker.length;
      mdLines.push(line);
      continue;
    }

    const echoMatch = ECHO_LINE_RE.exec(line);
    if (!echoMatch) {
      mdLines.push(line);
      continue;
    }

    const afterMarker = echoMatch[1] ?? "";
    const afterTrimmed = afterMarker.trim();

    // Pass 1: exact match (single or multi-line), preferring unused candidates first
    let matchedIdx = -1;
    let consumedLines = 1;
    let remainderOnLine = "";

    const tryExact = (allowUsed: boolean): boolean => {
      for (let ci = 0; ci < candidates.length; ci++) {
        if (!allowUsed && usedCandidateIndices.has(ci)) continue;
        const cand = candidates[ci]!;
        const count = cand.lines.length;
        if (i + count > lines.length) continue;
        if (count === 1) {
          if (afterTrimmed === cand.norm) {
            matchedIdx = ci;
            consumedLines = 1;
            return true;
          }
        } else {
          const slice = [afterMarker, ...lines.slice(i + 1, i + count)].join("\n").trim();
          if (slice === cand.norm) {
            matchedIdx = ci;
            consumedLines = count;
            return true;
          }
        }
      }
      return false;
    };

    const tryPrefixOnSameLine = (allowUsed: boolean): boolean => {
      // Sort single-line candidates longest-first so shorter prefixes don't steal longer follow-ups
      const order = candidates
        .map((c, idx) => ({ c, idx }))
        .filter(({ c, idx }) => c.lines.length === 1 && (allowUsed || !usedCandidateIndices.has(idx)))
        .sort((a, b) => b.c.norm.length - a.c.norm.length);
      for (const { c, idx } of order) {
        if (!afterTrimmed.startsWith(c.norm)) continue;
        const tail = afterTrimmed.slice(c.norm.length);
        if (/^[ \t]+\S/.test(tail)) {
          matchedIdx = idx;
          consumedLines = 1;
          remainderOnLine = tail.trimStart();
          return true;
        }
      }
      return false;
    };

    if (!tryExact(false) && !tryPrefixOnSameLine(false) && !tryExact(true)) {
      tryPrefixOnSameLine(true);
    }

    flushMarkdown();

    if (matchedIdx >= 0) {
      const cand = candidates[matchedIdx]!;
      usedCandidateIndices.add(matchedIdx);
      if (cand.followUpIndex >= 0) matchedFollowUpIndices.add(cand.followUpIndex);
      segments.push({
        kind: "followup",
        text: cand.entry.text.trim(),
        at: cand.entry.at,
        role: cand.entry.role,
        ...(cand.entry.images?.length ? { images: cand.entry.images } : {}),
        ...(cand.entry.attachments?.length ? { attachments: cand.entry.attachments } : {}),
      });
      i += consumedLines - 1;
      if (remainderOnLine) {
        mdLines.push(remainderOnLine);
      }
    } else if (afterTrimmed) {
      // Unlisted `[输入]` (e.g. historical slimmed events): still render cleanly instead of leaking raw marker
      segments.push({
        kind: "followup",
        text: afterTrimmed,
        role: "followup",
      });
    }
  }

  flushMarkdown();

  const trailingFollowUps = followUps.filter((_, idx) => !matchedFollowUpIndices.has(idx));
  return { segments, trailingFollowUps };
}

/**
 * Formats an assistant reply for clipboard copy or sharing: replaces raw `[输入]` echo markers
 * with clean Markdown blockquotes and paragraph breaks while leaving normal replies untouched.
 */
export function formatReplyForCopy(
  content: string,
  followUps: readonly DeliveredFollowUpEntry[] = [],
  answeredQuestions: readonly DeliveredFollowUpEntry[] = [],
): string {
  const clean = stripHallucinatedSystemMessages(content);
  if (!clean || !clean.includes("[输入]")) return clean;
  const { segments } = splitReplyWithFollowUps(clean, followUps, answeredQuestions);
  if (segments.length === 0) return clean;
  return segments
    .map((seg) => {
      if (seg.kind === "markdown") return seg.text;
      const prefix = seg.role === "answer" ? "回复" : "追问";
      const lines = seg.text.split("\n");
      return lines.map((l, idx) => (idx === 0 ? `> ${prefix}：${l}` : `> ${l}`)).join("\n");
    })
    .join("\n\n");
}
