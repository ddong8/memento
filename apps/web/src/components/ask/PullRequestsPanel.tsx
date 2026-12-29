"use client";

// Pull requests of the repository the conversation works in, read through the gh CLI signed in on the device:
// list with CI state, then one PR's description, checks, changed lines and comments, with merge (rebase by
// default: the user keeps history linear), "watch CI" (pushes the outcome to the phone) and open on GitHub.
import { useCallback, useEffect, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { api, type PullRequestChecks, type PullRequestDetail, type PullRequestSummary } from "@/lib/api-client";
import type { PullRequestWatch } from "@/lib/api/git";
import { formatApiError, formatCiFailurePrompt, formatPrCommentsPrompt } from "@/lib/ask/git-review";
import { showInAppToast } from "@/lib/native-notify";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";

function normalizeWatchCwd(p: string): string {
  return p.replace(/[\\/]+$/, "");
}

type PrState = "open" | "merged" | "closed";

const CHECK_STYLE: Record<PullRequestChecks["state"], { color: string; bg: string; zh: string; en: string }> = {
  success: { color: "var(--aurora-success)", bg: "var(--aurora-success-soft)", zh: "检查通过", en: "Checks passed" },
  failure: { color: "var(--aurora-danger)", bg: "var(--aurora-danger-soft)", zh: "检查失败", en: "Checks failed" },
  pending: { color: "var(--aurora-warn)", bg: "var(--aurora-warn-soft)", zh: "检查中", en: "Checks running" },
  none: { color: "var(--aurora-fg4)", bg: "var(--aurora-chip)", zh: "无检查", en: "No checks" },
};

export function ChecksBadge({ checks, isZh }: { checks: PullRequestChecks; isZh: boolean }) {
  const st = CHECK_STYLE[checks.state];
  const count = checks.state === "failure" ? checks.failed : checks.state === "pending" ? checks.pending : checks.passed;
  return (
    <span
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap"
      style={{ color: st.color, background: st.bg }}
    >
      <span style={{ width: 6, height: 6, borderRadius: 99, background: st.color, flexShrink: 0 }} />
      {isZh ? st.zh : st.en}
      {checks.total > 0 && <span className="tabular-nums opacity-80">{count}/{checks.total}</span>}
    </span>
  );
}

/** `gh pr diff` output with added / removed lines coloured. */
function PatchView({ diff }: { diff: string }) {
  if (!diff.trim()) return null;
  return (
    <pre className="text-[11.5px] leading-[1.55] font-mono overflow-x-auto rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] p-0 m-0">
      {diff.split("\n").map((line, i) => {
        const tone = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")
          ? { color: "var(--aurora-fg1)", background: "var(--aurora-chip)", fontWeight: 600 }
          : line.startsWith("@@")
            ? { color: "var(--aurora-accent)", background: "transparent" }
            : line.startsWith("+")
              ? { color: "var(--aurora-fg1)", background: "var(--aurora-success-soft)" }
              : line.startsWith("-")
                ? { color: "var(--aurora-fg1)", background: "var(--aurora-danger-soft)" }
                : { color: "var(--aurora-fg2)", background: "transparent" };
        return (
          <div key={i} className="px-3 whitespace-pre" style={tone}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function PullRequestsPanel({
  deviceId,
  cwd,
  isZh,
  onSendToAgent,
  conversationId,
}: {
  deviceId: string;
  cwd: string;
  isZh: boolean;
  onSendToAgent?: (prompt: string) => void;
  conversationId?: string | null;
}) {
  const [state, setState] = useState<PrState>("open");
  const [prs, setPrs] = useState<PullRequestSummary[] | null>(null);
  const [watches, setWatches] = useState<PullRequestWatch[]>([]);
  const [error, setError] = useState("");
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [settledSig, setSettledSig] = useState("");
  const [open, setOpen] = useState<PullRequestDetail | null>(null);
  const [opening, setOpening] = useState<number | null>(null);
  const [busy, setBusy] = useState<"" | "merge" | "watch" | "unwatch" | "fix_ci">("");
  const [fixingCheck, setFixingCheck] = useState<string | null>(null);

  const reqSig = deviceId && cwd ? `${deviceId}\0${cwd}\0${state}\0${refreshSeq}` : "";
  const loading = Boolean(reqSig) && settledSig !== reqSig;

  const resolveConversationId = useCallback((): string | null => {
    if (conversationId && conversationId.trim()) return conversationId.trim();
    if (typeof window !== "undefined") {
      const fromUrl = new URLSearchParams(window.location.search).get("conv");
      if (fromUrl && fromUrl.trim()) return fromUrl.trim();
    }
    return null;
  }, [conversationId]);

  const refreshWatches = useCallback(async () => {
    if (typeof api.listPullRequestWatches !== "function") return;
    try {
      const res = await api.listPullRequestWatches();
      const list = Array.isArray(res) ? (res as unknown as PullRequestWatch[]) : Array.isArray(res?.watches) ? res.watches : [];
      setWatches(list);
    } catch {
      // Silently ignore on older servers or offline state so PR viewing stays unaffected
    }
  }, []);

  const activeWatchFor = useCallback(
    (prNumber: number): PullRequestWatch | null => {
      const targetCwd = normalizeWatchCwd(cwd);
      return (
        watches.find(
          (w) =>
            w.status === "watching" &&
            w.pr_number === prNumber &&
            w.device_id === deviceId &&
            normalizeWatchCwd(w.cwd) === targetCwd,
        ) ?? null
      );
    },
    [cwd, deviceId, watches],
  );

  useEffect(() => {
    if (!deviceId || !cwd) return;
    let cancelled = false;
    api
      .listPullRequests({ device_id: deviceId, cwd, state })
      .then((res) => {
        if (cancelled) return;
        setPrs(res.prs);
        setError("");
      })
      .catch((e) => {
        if (cancelled) return;
        setError(formatApiError(e, isZh ? "读取 PR 失败" : "Failed to load pull requests"));
        setPrs(null);
      })
      .finally(() => {
        if (!cancelled) setSettledSig(reqSig);
      });
    if (typeof api.listPullRequestWatches === "function") {
      api
        .listPullRequestWatches()
        .then((res) => {
          if (cancelled) return;
          const list = Array.isArray(res) ? (res as unknown as PullRequestWatch[]) : Array.isArray(res?.watches) ? res.watches : [];
          setWatches(list);
        })
        .catch(() => {
          // Non-fatal fallback
        });
    }
    return () => {
      cancelled = true;
    };
  }, [cwd, deviceId, isZh, reqSig, state]);

  const load = useCallback(() => {
    setError("");
    setRefreshSeq((n) => n + 1);
  }, []);

  const openPr = async (n: number) => {
    setOpening(n);
    try {
      setOpen(await api.getPullRequest({ device_id: deviceId, cwd, number: n }));
    } catch (e) {
      showInAppToast(isZh ? "打不开这个 PR" : "Couldn't open the PR", formatApiError(e, ""));
    } finally {
      setOpening(null);
    }
  };

  const merge = async (method: "rebase" | "squash") => {
    if (!open) return;
    setBusy("merge");
    try {
      await api.mergePullRequest({ device_id: deviceId, cwd, number: open.number, method });
      showInAppToast(isZh ? "已合并" : "Merged", `#${open.number} ${open.title}`);
      setOpen(null);
      void load();
    } catch (e) {
      showInAppToast(isZh ? "合并失败" : "Merge failed", formatApiError(e, ""));
    } finally {
      setBusy("");
    }
  };

  const watch = async () => {
    if (!open) return;
    setBusy("watch");
    try {
      const resolvedConvId = resolveConversationId();
      const res = await api.watchPullRequestChecks({
        device_id: deviceId,
        cwd,
        number: open.number,
        ...(resolvedConvId ? { conversation_id: resolvedConvId } : {}),
      });
      const watchId = res?.watch_id ?? res?.id;
      const returnedWatch =
        res?.watch ??
        (watchId
          ? {
              id: watchId,
              device_id: deviceId,
              cwd,
              pr_number: open.number,
              pr_title: open.title,
              pr_url: open.url,
              conversation_id: resolvedConvId,
              status: res?.status || "watching",
            }
          : null);
      if (returnedWatch) {
        setWatches((prev) => [
          returnedWatch,
          ...prev.filter(
            (w) =>
              w.id !== returnedWatch.id &&
              !(
                w.pr_number === open.number &&
                w.device_id === deviceId &&
                normalizeWatchCwd(w.cwd) === normalizeWatchCwd(cwd)
              ),
          ),
        ]);
      } else {
        void refreshWatches();
      }
      showInAppToast(isZh ? "盯着了" : "Watching", isZh ? "检查跑完会推送到手机" : "You'll get a push when the checks finish");
    } catch (e) {
      showInAppToast(isZh ? "没盯上" : "Couldn't watch", formatApiError(e, ""));
    } finally {
      setBusy("");
    }
  };

  const stopWatch = async (watchItem: PullRequestWatch) => {
    setBusy("unwatch");
    const prev = watches;
    setWatches((cur) => cur.filter((w) => w.id !== watchItem.id));
    try {
      await api.stopPullRequestWatch(watchItem.id);
      showInAppToast(isZh ? "已停止监听" : "Stopped watching", `#${watchItem.pr_number}`);
    } catch (e) {
      setWatches(prev);
      showInAppToast(isZh ? "停止监听失败" : "Couldn't stop watch", formatApiError(e, ""));
    } finally {
      setBusy("");
    }
  };

  const fixFailedCheck = async (check: { name: string; url?: string }) => {
    if (!open || !onSendToAgent) return;
    setFixingCheck(check.name);
    setBusy("fix_ci");
    try {
      let logText = "";
      try {
        const res = await api.getPullRequestCheckLogs({
          device_id: deviceId,
          cwd,
          check_url: check.url || undefined,
          head_branch: open.headRefName || undefined,
          check_name: check.name,
        });
        logText = res.log || "";
      } catch (e) {
        // Still allow handing off the failing check name + URL even if logs expired
        logText = `(拉取原始日志失败：${formatApiError(e, "")}${check.url ? `\n链接：${check.url}` : ""})`;
      }
      const prompt = formatCiFailurePrompt(open, check.name, logText, isZh);
      onSendToAgent(prompt);
    } finally {
      setFixingCheck(null);
      setBusy("");
    }
  };

  const sendReviewCommentsToAgent = (items: Array<{ author?: string; path?: string; line?: number | null; body: string }>) => {
    if (!open || !onSendToAgent || !items.length) return;
    onSendToAgent(formatPrCommentsPrompt(open, items, isZh));
  };

  if (open) {
    const canMerge = open.state === "OPEN" && !open.isDraft;
    const activeWatch = activeWatchFor(open.number);
    return (
      <div className="flex flex-col gap-3 p-3 sm:p-4 min-w-0" data-testid="pr-detail">
        <button
          type="button"
          onClick={() => setOpen(null)}
          className="self-start inline-flex items-center gap-1 text-[12px] text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] cursor-pointer"
        >
          <Icon name="arrow_left" size={13} />
          {isZh ? "返回 PR 列表" : "All pull requests"}
        </button>
        <div className="flex flex-col gap-1.5 min-w-0">
          <div className="text-[15px] font-semibold text-[var(--aurora-fg1)] leading-snug break-words">
            <span className="text-[var(--aurora-fg3)] font-normal mr-1.5">#{open.number}</span>
            {open.title}
          </div>
          <div className="flex items-center gap-2 flex-wrap text-[11.5px] text-[var(--aurora-fg3)]">
            <span>{open.author}</span>
            <span className="font-mono truncate max-w-full">{open.headRefName} → {open.baseRefName}</span>
            {typeof open.additions === "number" && (
              <span className="tabular-nums">
                <span style={{ color: "var(--aurora-success)" }}>+{open.additions}</span>{" "}
                <span style={{ color: "var(--aurora-danger)" }}>-{open.deletions}</span>
              </span>
            )}
            <ChecksBadge checks={open.checks} isZh={isZh} />
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {canMerge && (
            <>
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => void merge("rebase")}
                className="px-3 py-1.5 rounded-lg text-[12.5px] font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] disabled:opacity-60 disabled:hover:bg-[var(--aurora-send-bg)] transition-colors cursor-pointer"
                aria-label={isZh ? "变基合并，保持历史线性" : "Rebase and merge (linear history)"}
              >
                {busy === "merge" ? (isZh ? "合并中…" : "Merging…") : isZh ? "变基合并" : "Rebase & merge"}
              </button>
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => void merge("squash")}
                className="px-3 py-1.5 rounded-lg text-[12.5px] font-medium text-[var(--aurora-fg1)] border border-[var(--aurora-border)] bg-[var(--aurora-chip)] disabled:opacity-60 cursor-pointer"
              >
                {isZh ? "压成一个提交合并" : "Squash & merge"}
              </button>
            </>
          )}
          {activeWatch ? (
            <div
              data-testid="pr-active-watch"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[12px] font-medium"
              style={{
                color: "var(--aurora-success)",
                background: "var(--aurora-success-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)",
              }}
            >
              <span
                aria-hidden="true"
                className="inline-block h-1.5 w-1.5 rounded-full animate-pulse"
                style={{ background: "var(--aurora-success)" }}
              />
              <Icon name="eye" size={12} />
              <span>{isZh ? "监听中" : "Watching"}</span>
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => void stopWatch(activeWatch)}
                data-testid="pr-stop-watch"
                className="ml-1 px-1.5 py-0.5 rounded-md text-[11px] font-semibold cursor-pointer disabled:opacity-50 transition-colors hover:opacity-85"
                style={{
                  color: "var(--aurora-fg2)",
                  background: "var(--aurora-surface-solid)",
                  border: "1px solid var(--aurora-border)",
                }}
              >
                {busy === "unwatch" ? (isZh ? "取消中…" : "Stopping…") : isZh ? "停止监听" : "Stop"}
              </button>
            </div>
          ) : (
            (open.checks.state === "pending" || open.state === "OPEN") && (
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => void watch()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-[12.5px] font-medium text-[var(--aurora-accent)] border border-[var(--aurora-accent)]/40 bg-[var(--aurora-accent-soft)] disabled:opacity-60 cursor-pointer"
              >
                <Icon name="eye" size={13} />
                {open.checks.state === "pending"
                  ? isZh
                    ? "盯 CI，跑完推送"
                    : "Watch CI"
                  : isZh
                    ? "监听 PR 动态"
                    : "Watch PR"}
              </button>
            )
          )}
          {onSendToAgent && open.checks.state === "failure" && (() => {
            const firstFailed = open.check_runs.find((c) => {
              const done = !c.status || c.status.toUpperCase() === "COMPLETED";
              const ok = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion.toUpperCase());
              return done && !ok;
            });
            if (!firstFailed) return null;
            return (
              <button
                type="button"
                disabled={busy !== ""}
                onClick={() => void fixFailedCheck(firstFailed)}
                data-testid="pr-fix-failed-ci"
                className="aurora-btn-danger inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-[12.5px] font-semibold text-white transition-colors disabled:opacity-60 cursor-pointer"
              >
                <Icon name={busy === "fix_ci" ? "refresh" : "zap"} size={13} className={busy === "fix_ci" ? "animate-spin" : ""} />
                {busy === "fix_ci" ? (isZh ? "拉取失败日志中…" : "Fetching CI logs…") : isZh ? "拉取失败 CI 日志交给智能体修" : "Fix failing CI with Agent"}
              </button>
            );
          })()}
          <a
            href={open.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-[12.5px] text-[var(--aurora-fg2)] border border-[var(--aurora-border)] hover:text-[var(--aurora-accent)]"
          >
            <Icon name="external_link" size={12} />
            GitHub
          </a>
        </div>

        {open.check_runs.length > 0 && (
          <div className="rounded-xl border border-[var(--aurora-border)] divide-y divide-[var(--aurora-border)]">
            {open.check_runs.map((c, i) => {
              const done = !c.status || c.status.toUpperCase() === "COMPLETED";
              const ok = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion.toUpperCase());
              const failed = done && !ok;
              const color = !done ? "var(--aurora-warn)" : ok ? "var(--aurora-success)" : "var(--aurora-danger)";
              return (
                <div key={i} className="flex items-center gap-2 px-3 py-2 text-[12px] text-[var(--aurora-fg2)] min-w-0">
                  <span style={{ width: 7, height: 7, borderRadius: 99, background: color, flexShrink: 0 }} />
                  <a href={c.url || undefined} target="_blank" rel="noreferrer" className="truncate flex-1 min-w-0 hover:text-[var(--aurora-accent)]">
                    {c.name}
                  </a>
                  <span className="text-[11px] shrink-0" style={{ color }}>
                    {!done ? (isZh ? "进行中" : "running") : ok ? (isZh ? "通过" : "passed") : isZh ? "失败" : "failed"}
                  </span>
                  {failed && onSendToAgent && (
                    <button
                      type="button"
                      disabled={busy !== ""}
                      onClick={() => void fixFailedCheck(c)}
                      className="px-2 py-0.5 rounded-md text-[11px] font-semibold shrink-0 cursor-pointer disabled:opacity-50"
                      style={{ color: "var(--aurora-danger)", background: "var(--aurora-danger-soft)", border: "1px solid color-mix(in srgb, var(--aurora-danger) 32%, transparent)" }}
                    >
                      {fixingCheck === c.name ? (isZh ? "拉日志…" : "Logs…") : isZh ? "让智能体修" : "Fix"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {open.body?.trim() && (
          <div className="prose max-w-none rounded-xl border border-[var(--aurora-border)] p-3 text-[13px]">
            <MarkdownViewer content={open.body} compactText={true} />
          </div>
        )}

        <PatchView diff={open.diff} />
        {open.diff_truncated && <div className="text-[11.5px] text-[var(--aurora-fg3)]">{isZh ? "改动太大，只显示了前一部分，完整内容在 GitHub 上看" : "Diff truncated; see GitHub for the rest"}</div>}

        {((open.review_comments || []).length > 0 || (open.comments || []).length > 0) && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-[var(--aurora-fg1)]">
                {isZh
                  ? `Review 与讨论评论（${(open.review_comments?.length || 0) + (open.comments?.length || 0)}）`
                  : `Review & Discussion (${(open.review_comments?.length || 0) + (open.comments?.length || 0)})`}
              </span>
              {onSendToAgent && (
                <button
                  type="button"
                  data-testid="pr-send-all-comments"
                  onClick={() =>
                    sendReviewCommentsToAgent([
                      ...(open.review_comments || []).map((rc) => ({ author: rc.author, path: rc.path, line: rc.line, body: rc.body })),
                      ...(open.comments || []).map((c) => ({ author: c.author?.login, body: c.body || "" })),
                    ])
                  }
                  className="px-2.5 py-1 rounded-lg text-[11.5px] font-semibold text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] border border-[var(--aurora-accent)]/30 cursor-pointer"
                >
                  {isZh ? "全部评论交给智能体处理" : "Send all comments to Agent"}
                </button>
              )}
            </div>
            {(open.review_comments || []).map((rc, i) => (
              <div key={`rc-${i}`} className="rounded-xl border border-[var(--aurora-border)] p-3 text-[12.5px] bg-[var(--aurora-surface-mute)]">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[11.5px] font-semibold text-[var(--aurora-fg2)]">{rc.author || "reviewer"}</span>
                    {rc.path && (
                      <span className="font-mono text-[11px] text-[var(--aurora-accent)] truncate">
                        {rc.path}{rc.line ? `:${rc.line}` : ""}
                      </span>
                    )}
                  </div>
                  {onSendToAgent && (
                    <button
                      type="button"
                      onClick={() => sendReviewCommentsToAgent([{ author: rc.author, path: rc.path, line: rc.line, body: rc.body }])}
                      className="px-2 py-0.5 rounded-md text-[11px] font-medium text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] shrink-0 cursor-pointer"
                    >
                      {isZh ? "交给智能体" : "Send to Agent"}
                    </button>
                  )}
                </div>
                <MarkdownViewer content={rc.body || ""} compactText={true} />
              </div>
            ))}
            {(open.comments || []).map((c, i) => (
              <div key={`c-${i}`} className="rounded-xl border border-[var(--aurora-border)] p-3 text-[12.5px]">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="text-[11.5px] font-semibold text-[var(--aurora-fg2)]">{c.author?.login || ""}</div>
                  {onSendToAgent && (
                    <button
                      type="button"
                      onClick={() => sendReviewCommentsToAgent([{ author: c.author?.login, body: c.body || "" }])}
                      className="px-2 py-0.5 rounded-md text-[11px] font-medium text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] shrink-0 cursor-pointer"
                    >
                      {isZh ? "交给智能体" : "Send to Agent"}
                    </button>
                  )}
                </div>
                <MarkdownViewer content={c.body || ""} compactText={true} />
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 p-3 sm:p-4 min-w-0" data-testid="pr-list">
      <div className="flex items-center gap-1">
        {(["open", "merged", "closed"] as const).map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setState(s)}
            className="px-2.5 py-1 rounded-md text-[12px] font-medium cursor-pointer"
            style={{
              background: state === s ? "var(--aurora-accent-soft)" : "transparent",
              color: state === s ? "var(--aurora-accent)" : "var(--aurora-fg3)",
            }}
          >
            {isZh ? { open: "进行中", merged: "已合并", closed: "已关闭" }[s] : s}
          </button>
        ))}
        <button type="button" onClick={() => void load()} className="ml-auto p-1 text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] cursor-pointer" aria-label={isZh ? "刷新" : "Refresh"}>
          <Icon name="refresh" size={14} />
        </button>
      </div>

      {loading && !prs && <div className="text-[12.5px] text-[var(--aurora-fg3)] py-6 text-center">{isZh ? "正在从设备读取…" : "Loading from the device…"}</div>}
      {error && (
        <div
          className="text-[12.5px] rounded-xl p-3 break-words"
          style={{
            color: "var(--aurora-danger)",
            background: "var(--aurora-danger-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-danger) 30%, transparent)",
          }}
        >
          {error}
        </div>
      )}
      {prs && prs.length === 0 && !error && (
        <div className="text-[12.5px] text-[var(--aurora-fg3)] py-6 text-center">{isZh ? "没有 PR" : "No pull requests"}</div>
      )}

      {prs && prs.length > 0 && (
        <div className="rounded-xl border border-[var(--aurora-border)] divide-y divide-[var(--aurora-border)] overflow-hidden">
          {prs.map((pr) => (
            <button
              key={pr.number}
              type="button"
              onClick={() => void openPr(pr.number)}
              className="w-full text-left px-3 py-2.5 hover:bg-[var(--aurora-chip)] cursor-pointer flex flex-col gap-1 min-w-0"
              style={{ opacity: opening != null && opening !== pr.number ? 0.6 : 1 }}
            >
              <div className="flex items-start gap-2 min-w-0">
                <span className="text-[12px] text-[var(--aurora-fg3)] tabular-nums shrink-0 pt-px">#{pr.number}</span>
                <span className="text-[13px] font-medium text-[var(--aurora-fg1)] leading-snug break-words flex-1 min-w-0">
                  {pr.isDraft && <span className="text-[11px] text-[var(--aurora-fg3)] mr-1">{isZh ? "[草稿]" : "[Draft]"}</span>}
                  {pr.title}
                </span>
                {opening === pr.number && <span className="text-[11px] text-[var(--aurora-fg3)] shrink-0">{isZh ? "打开中…" : "Opening…"}</span>}
              </div>
              <div className="flex items-center gap-2 flex-wrap text-[11px] text-[var(--aurora-fg3)] pl-7">
                <span>{pr.author}</span>
                <span className="font-mono truncate max-w-[180px]">{pr.headRefName}</span>
                <ChecksBadge checks={pr.checks} isZh={isZh} />
                {activeWatchFor(pr.number) && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10.5px] font-medium whitespace-nowrap"
                    style={{
                      color: "var(--aurora-success)",
                      background: "var(--aurora-success-soft)",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className="inline-block h-1.5 w-1.5 rounded-full"
                      style={{ background: "var(--aurora-success)" }}
                    />
                    {isZh ? "监听中" : "Watching"}
                  </span>
                )}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
