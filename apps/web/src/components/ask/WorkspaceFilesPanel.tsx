"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api-client";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Skeleton } from "@/components/aurora/primitives";
import { formatApiError, formatWorkspaceFileCommentPrompt } from "@/lib/ask/git-review";
import { showInAppToast } from "@/lib/native-notify";

interface WorkspaceFilesPanelProps {
  deviceId: string;
  cwd: string;
  isZh: boolean;
  onSendToAgent?: (prompt: string) => void;
}

export function WorkspaceFilesPanel({ deviceId, cwd, isZh, onSendToAgent }: WorkspaceFilesPanelProps) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [listRefreshSeq, setListRefreshSeq] = useState(0);
  const [settledListSig, setSettledListSig] = useState("");
  const [listError, setListError] = useState("");
  const [query, setQuery] = useState("");

  const [selectedPath, setSelectedPath] = useState("");
  const [fileContent, setFileContent] = useState("");
  const [fileBinary, setFileBinary] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState("");

  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);

  const [commentLine, setCommentLine] = useState<{ line: number; text: string } | null>(null);
  const [commentText, setCommentText] = useState("");
  const [visibleFilesLimit, setVisibleFilesLimit] = useState(120);
  const [visibleLinesLimit, setVisibleLinesLimit] = useState(500);

  const scopeKey = `${deviceId}\0${cwd}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (scopeKey !== prevScopeKey) {
    setPrevScopeKey(scopeKey);
    setSelectedPath("");
    setFileContent("");
    setEditing(false);
  }

  const listSig = deviceId && cwd ? `${scopeKey}\0${listRefreshSeq}` : "";
  const loadingList = Boolean(listSig) && settledListSig !== listSig;

  useEffect(() => {
    if (!deviceId || !cwd) return;
    let cancelled = false;
    api
      .listWorkspaceFiles({ device_id: deviceId, cwd })
      .then((res) => {
        if (cancelled) return;
        setFiles(res.files || []);
        setTruncated(Boolean(res.truncated));
        setListError("");
      })
      .catch((e) => {
        if (cancelled) return;
        setListError(formatApiError(e, isZh ? "读取文件列表失败" : "Failed to list files"));
        setFiles(null);
      })
      .finally(() => {
        if (!cancelled) setSettledListSig(listSig);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, deviceId, isZh, listSig]);

  const loadList = useCallback(() => {
    setListError("");
    setListRefreshSeq((n) => n + 1);
  }, []);

  const openFile = useCallback(
    async (relPath: string) => {
      setSelectedPath(relPath);
      setEditing(false);
      setCommentLine(null);
      setCommentText("");
      setVisibleLinesLimit(500);
      setLoadingFile(true);
      setFileError("");
      try {
        const res = await api.readWorkspaceFile({ device_id: deviceId, cwd, path: relPath });
        setFileBinary(Boolean(res.binary));
        setFileContent(res.content || "");
        setDraftContent(res.content || "");
      } catch (e) {
        setFileError(formatApiError(e, isZh ? "读取文件失败" : "Failed to read file"));
        setFileContent("");
      } finally {
        setLoadingFile(false);
      }
    },
    [cwd, deviceId, isZh],
  );

  const handleSave = async () => {
    if (!selectedPath) return;
    setSaving(true);
    try {
      await api.writeWorkspaceFile({ device_id: deviceId, cwd, path: selectedPath, content: draftContent });
      setFileContent(draftContent);
      setEditing(false);
      showInAppToast(isZh ? "已保存" : "Saved", selectedPath);
    } catch (e) {
      showInAppToast(isZh ? "保存失败" : "Save failed", formatApiError(e, ""));
    } finally {
      setSaving(false);
    }
  };

  const handleSendLineComment = () => {
    if (!selectedPath || !commentLine || !commentText.trim() || !onSendToAgent) return;
    const prompt = formatWorkspaceFileCommentPrompt(selectedPath, commentLine.line, commentLine.text, commentText, isZh);
    onSendToAgent(prompt);
    setCommentLine(null);
    setCommentText("");
  };

  const filtered = useMemo(() => {
    const list = files || [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((p) => p.toLowerCase().includes(q));
  }, [files, query]);

  const visibleFiles = useMemo(() => filtered.slice(0, visibleFilesLimit), [filtered, visibleFilesLimit]);
  const lines = useMemo(() => fileContent.split("\n"), [fileContent]);
  const visibleLines = useMemo(() => lines.slice(0, visibleLinesLimit), [lines, visibleLinesLimit]);

  return (
    <div className="flex-1 min-h-0 flex flex-col sm:flex-row overflow-hidden" data-testid="workspace-files-panel">
      {/* Left file explorer */}
      <aside className="sm:w-64 shrink-0 border-b sm:border-b-0 sm:border-r border-[var(--aurora-border)] flex flex-col min-h-0 max-h-[38dvh] sm:max-h-none bg-[var(--aurora-surface-mute)]">
        <div className="p-2 border-b border-[var(--aurora-border)] flex items-center gap-1.5">
          <div className="relative flex-1 min-w-0">
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setVisibleFilesLimit(120);
              }}
              placeholder={isZh ? "筛选文件路径..." : "Filter files..."}
              className="w-full px-2.5 py-1 rounded-lg text-[12px] bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
            />
          </div>
          <button
            type="button"
            onClick={() => void loadList()}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] hover:bg-[var(--aurora-chip)] cursor-pointer transition-colors"
            aria-label={isZh ? "刷新文件列表" : "Refresh files"}
          >
            <Icon name="refresh" size={13} className={loadingList ? "animate-spin" : ""} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {loadingList && !files && (
            <div className="p-2 space-y-2">
              {Array.from({ length: 8 }).map((_, idx) => (
                <Skeleton key={idx} width={`${68 + (idx % 3) * 10}%`} height={34} radius={8} />
              ))}
            </div>
          )}
          {listError && <div className="text-[12px] text-[var(--aurora-danger)] p-2.5 break-words">{listError}</div>}
          {!loadingList && !listError && filtered.length === 0 && (
            <div className="text-[12px] text-[var(--aurora-fg3)] p-4 text-center">{isZh ? "没有匹配的文件" : "No matching files"}</div>
          )}
          {visibleFiles.map((p) => {
            const active = p === selectedPath;
            const slash = p.lastIndexOf("/");
            const base = slash >= 0 ? p.slice(slash + 1) : p;
            const dir = slash >= 0 ? p.slice(0, slash) : ".";
            return (
              <button
                key={p}
                type="button"
                onClick={() => void openFile(p)}
                className="w-full text-left px-2 py-1.5 rounded-lg flex flex-col gap-0.5 cursor-pointer transition-colors"
                style={{
                  background: active ? "var(--aurora-accent-soft)" : "transparent",
                  border: active ? "1px solid color-mix(in srgb, var(--aurora-accent) 30%, transparent)" : "1px solid transparent",
                }}
              >
                <span className="text-[12px] font-mono font-medium text-[var(--aurora-fg1)] truncate">{base}</span>
                <span className="text-[10.5px] font-mono text-[var(--aurora-fg4)] truncate">{dir}</span>
              </button>
            );
          })}
          {filtered.length > visibleFilesLimit && (
            <button
              type="button"
              onClick={() => setVisibleFilesLimit((prev) => prev + 120)}
              className="w-full mt-1 py-1.5 rounded-lg border border-dashed border-[var(--aurora-border)] text-[11.5px] text-[var(--aurora-fg2)] hover:border-[var(--aurora-accent)] hover:text-[var(--aurora-accent)] transition-colors cursor-pointer"
            >
              {isZh
                ? `加载更多文件（剩余 ${filtered.length - visibleFilesLimit} 个）`
                : `Load more files (${filtered.length - visibleFilesLimit} left)`}
            </button>
          )}
          {truncated && (
            <div className="text-[10.5px] text-[var(--aurora-fg4)] px-2 py-1.5">
              {isZh ? "仅展示前 800 个文件，可用上方搜索过滤" : "Showing first 800 files"}
            </div>
          )}
        </div>
      </aside>

      {/* Right file viewer / lightweight editor */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {!selectedPath ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-[12.5px] text-[var(--aurora-fg3)] gap-2">
            <Icon name="file_text" size={20} style={{ color: "var(--aurora-fg4)" }} />
            <span>{isZh ? "从左侧选择任意工作区文件查看、直接编辑，或点击代码行发送修改意见给智能体" : "Pick a file on the left to inspect, edit, or send line feedback to the agent"}</span>
          </div>
        ) : (
          <>
            <div className="px-3 py-2 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex items-center justify-between gap-2 shrink-0">
              <span className="font-mono text-[12px] font-semibold text-[var(--aurora-fg1)] truncate min-w-0">{selectedPath}</span>
              <div className="flex items-center gap-1.5 shrink-0">
                {!fileBinary && !loadingFile && !fileError && (
                  editing ? (
                    <>
                      <Btn variant="glass" size="sm" onClick={() => { setEditing(false); setDraftContent(fileContent); }} disabled={saving}>
                        {isZh ? "取消" : "Cancel"}
                      </Btn>
                      <button
                        type="button"
                        disabled={saving || draftContent === fileContent}
                        onClick={() => void handleSave()}
                        className="px-2.5 py-1 rounded-lg text-[12px] font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] disabled:opacity-50 disabled:hover:bg-[var(--aurora-send-bg)] transition-colors cursor-pointer"
                      >
                        {saving ? (isZh ? "保存中…" : "Saving…") : isZh ? "保存到设备" : "Save"}
                      </button>
                    </>
                  ) : (
                    <Btn variant="glass" size="sm" icon="code" onClick={() => setEditing(true)}>
                      {isZh ? "编辑" : "Edit"}
                    </Btn>
                  )
                )}
              </div>
            </div>

            {loadingFile ? (
              <div className="flex-1 p-4 space-y-2.5 overflow-hidden">
                {Array.from({ length: 12 }).map((_, idx) => (
                  <Skeleton key={idx} width={`${48 + ((idx * 19) % 48)}%`} height={15} radius={5} />
                ))}
              </div>
            ) : fileError ? (
              <div className="p-4 text-[12.5px] text-[var(--aurora-danger)]">{fileError}</div>
            ) : fileBinary ? (
              <div className="p-6 text-[12.5px] text-[var(--aurora-fg3)] text-center">
                {isZh ? "二进制文件，不支持文本查看与编辑。" : "Binary file cannot be previewed as text."}
              </div>
            ) : editing ? (
              <textarea
                value={draftContent}
                onChange={(e) => setDraftContent(e.target.value)}
                spellCheck={false}
                className="flex-1 w-full p-3 font-mono text-[12px] leading-[1.6] bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg1)] outline-none resize-none"
              />
            ) : (
              <div className="flex-1 overflow-auto font-mono text-[12px] leading-[1.55]">
                {visibleLines.map((ln, idx) => {
                  const lineNum = idx + 1;
                  const active = commentLine?.line === lineNum;
                  return (
                    <div key={lineNum}>
                      <div
                        role={onSendToAgent ? "button" : undefined}
                        tabIndex={onSendToAgent ? 0 : undefined}
                        onClick={() => {
                          if (!onSendToAgent) return;
                          setCommentLine((prev) => (prev?.line === lineNum ? null : { line: lineNum, text: ln }));
                          setCommentText("");
                        }}
                        className={`flex items-stretch ${onSendToAgent ? "hover:bg-[var(--aurora-chip)] cursor-pointer group" : ""}`}
                      >
                        <span className="w-11 px-2 text-right select-none text-[11px] text-[var(--aurora-fg4)] shrink-0 border-r border-[var(--aurora-border)]/40 tabular-nums">
                          {lineNum}
                        </span>
                        <span className="flex-1 px-3 whitespace-pre text-[var(--aurora-fg1)]">{ln || " "}</span>
                        {onSendToAgent && (
                          <span className="px-2 opacity-60 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 text-[10.5px] text-[var(--aurora-accent)] select-none shrink-0 flex items-center transition-opacity">
                            <Icon name="plus" size={11} />
                          </span>
                        )}
                      </div>
                      {active && onSendToAgent && (
                        <div className="mx-3 my-2 p-2.5 rounded-xl border border-[var(--aurora-accent)] bg-[var(--aurora-surface-solid)] font-sans shadow-sm">
                          <div className="text-[11px] font-mono text-[var(--aurora-accent)] font-semibold mb-1">
                            {selectedPath}:{lineNum}
                          </div>
                          <textarea
                            value={commentText}
                            onChange={(e) => setCommentText(e.target.value)}
                            rows={2}
                            autoFocus
                            placeholder={isZh ? "输入针对该行的修改意见，直接发给智能体…" : "Describe what to change here…"}
                            className="w-full p-2 rounded-lg text-[12px] bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
                          />
                          <div className="flex justify-end gap-1.5 mt-1.5">
                            <Btn variant="glass" size="sm" onClick={() => setCommentLine(null)}>
                              {isZh ? "取消" : "Cancel"}
                            </Btn>
                            <button
                              type="button"
                              disabled={!commentText.trim()}
                              onClick={handleSendLineComment}
                              className="px-2.5 py-1 rounded-lg text-[12px] font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] disabled:opacity-50 disabled:hover:bg-[var(--aurora-send-bg)] transition-colors cursor-pointer"
                            >
                              {isZh ? "发送给智能体" : "Send to Agent"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                {lines.length > visibleLinesLimit && (
                  <div className="p-3 text-center font-sans border-t border-[var(--aurora-border)]">
                    <button
                      type="button"
                      onClick={() => setVisibleLinesLimit((prev) => prev + 500)}
                      className="px-3.5 py-1.5 rounded-lg border border-dashed border-[var(--aurora-border)] text-[12px] text-[var(--aurora-fg2)] hover:border-[var(--aurora-accent)] hover:text-[var(--aurora-accent)] transition-colors cursor-pointer"
                    >
                      {isZh
                        ? `加载更多代码行（已展示 ${visibleLinesLimit} / ${lines.length} 行）`
                        : `Load more lines (${visibleLinesLimit} / ${lines.length})`}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
