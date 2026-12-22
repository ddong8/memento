"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSheetViewport } from "@/hooks/useSheetViewport";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";

import { Icon, type IconName } from "@/components/aurora/Icon";
import { api, type RemoteDirectoryEntry, type RemoteDirectoryRoot } from "@/lib/api-client";
import { buildDirectoryBreadcrumbs, type DeviceOsKind } from "@/lib/ask/directory-picker";

export interface RemoteDirectoryPickerModalProps {
  open: boolean;
  deviceId: string;
  deviceName: string;
  deviceOs: DeviceOsKind;
  initialPath?: string;
  quickPaths?: RemoteDirectoryRoot[];
  isZh: boolean;
  onClose: () => void;
  onSelect: (selectedPath: string) => void;
}

function osIconName(os: DeviceOsKind, platform?: string): IconName {
  const p = (platform || "").toLowerCase();
  if (p === "win32" || os === "windows") return "windows";
  if (p === "darwin") return "apple";
  if (p === "linux") return "linux";
  return "devices";
}

export function RemoteDirectoryPickerModal({
  open,
  deviceId,
  deviceName,
  deviceOs,
  initialPath = "",
  quickPaths = [],
  isZh,
  onClose,
  onSelect,
}: RemoteDirectoryPickerModalProps) {
  const sheet = useSheetViewport(open);
  useMobileOverlay(open);
  useDialogFocusTrap(sheet, open);
  const [currentPath, setCurrentPath] = useState("");
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [homePath, setHomePath] = useState("");
  const [platform, setPlatform] = useState("");
  const [sep, setSep] = useState(deviceOs === "windows" ? "\\" : "/");
  const [roots, setRoots] = useState<RemoteDirectoryRoot[]>([]);
  const [entries, setEntries] = useState<RemoteDirectoryEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [manualLoading, setManualLoading] = useState(false);
  const [settledOpenKey, setSettledOpenKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);

  const [creating, setCreating] = useState(false);
  const [newDirName, setNewDirName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");

  const reqSeqRef = useRef(0);
  const newDirInputRef = useRef<HTMLInputElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);

  const loadDir = useCallback(
    async (targetPath: string, hiddenFlag: boolean, fallbackToHomeOnMissing = false) => {
      const seq = ++reqSeqRef.current;
      setManualLoading(true);
      setError(null);
      try {
        const res = await api.listDeviceDirectories(deviceId, targetPath, hiddenFlag);
        if (seq !== reqSeqRef.current) return;
        if (res.home) setHomePath(res.home);
        if (res.platform) setPlatform(res.platform);
        if (res.sep) setSep(res.sep);
        if (Array.isArray(res.roots) && res.roots.length > 0) setRoots(res.roots);

        if (!res.ok) {
          // If the previously typed/stored path doesn't exist on the target device (e.g. stale or foreign OS path),
          // automatically land in the target device's home directory so the user can browse right away.
          if (fallbackToHomeOnMissing && targetPath.trim()) {
            const homeRes = await api.listDeviceDirectories(deviceId, "", hiddenFlag);
            if (seq !== reqSeqRef.current) return;
            if (homeRes.ok) {
              setCurrentPath(homeRes.path || "");
              setParentPath(homeRes.parent ?? null);
              setHomePath(homeRes.home || "");
              setPlatform(homeRes.platform || "");
              setSep(homeRes.sep || (deviceOs === "windows" ? "\\" : "/"));
              setRoots(homeRes.roots || []);
              setEntries(homeRes.entries || []);
              setTruncated(Boolean(homeRes.truncated));
              setFilter("");
              return;
            }
          }
          setError(res.error || (isZh ? "无法读取目标设备目录" : "Failed to list remote directory"));
          return;
        }

        setCurrentPath(res.path || "");
        setParentPath(res.parent ?? null);
        setEntries(res.entries || []);
        setTruncated(Boolean(res.truncated));
        setFilter("");
      } catch (e) {
        if (seq !== reqSeqRef.current) return;
        setError(e instanceof Error ? e.message : isZh ? "无法读取目标设备目录" : "Failed to list remote directory");
      } finally {
        if (seq === reqSeqRef.current) setManualLoading(false);
      }
    },
    [deviceId, deviceOs, isZh],
  );

  const openKey = open ? `${deviceId}\0${initialPath}\0${showHidden ? 1 : 0}` : "";
  const [prevOpenKey, setPrevOpenKey] = useState(openKey);
  if (openKey !== prevOpenKey) {
    setPrevOpenKey(openKey);
    if (open) {
      setCreating(false);
      setNewDirName("");
      setCreateError(null);
      setEditingPath(false);
      setFilter("");
      setEntries([]);
      setRoots([]);
      setCurrentPath("");
      setParentPath(null);
      setError(null);
    }
  }

  const loading = manualLoading || (Boolean(openKey) && settledOpenKey !== openKey);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const seq = ++reqSeqRef.current;
    (async () => {
      try {
        const res = await api.listDeviceDirectories(deviceId, initialPath, showHidden);
        if (cancelled || seq !== reqSeqRef.current) return;
        if (res.home) setHomePath(res.home);
        if (res.platform) setPlatform(res.platform);
        if (res.sep) setSep(res.sep);
        if (Array.isArray(res.roots) && res.roots.length > 0) setRoots(res.roots);

        if (!res.ok) {
          if (initialPath.trim()) {
            const homeRes = await api.listDeviceDirectories(deviceId, "", showHidden);
            if (cancelled || seq !== reqSeqRef.current) return;
            if (homeRes.ok) {
              setCurrentPath(homeRes.path || "");
              setParentPath(homeRes.parent ?? null);
              setHomePath(homeRes.home || "");
              setPlatform(homeRes.platform || "");
              setSep(homeRes.sep || (deviceOs === "windows" ? "\\" : "/"));
              setRoots(homeRes.roots || []);
              setEntries(homeRes.entries || []);
              setTruncated(Boolean(homeRes.truncated));
              setFilter("");
              return;
            }
          }
          setError(res.error || (isZh ? "无法读取目标设备目录" : "Failed to list remote directory"));
          return;
        }

        setCurrentPath(res.path || "");
        setParentPath(res.parent ?? null);
        setEntries(res.entries || []);
        setTruncated(Boolean(res.truncated));
        setFilter("");
      } catch (e) {
        if (cancelled || seq !== reqSeqRef.current) return;
        setError(e instanceof Error ? e.message : isZh ? "无法读取目标设备目录" : "Failed to list remote directory");
      } finally {
        if (!cancelled && seq === reqSeqRef.current) setSettledOpenKey(openKey);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, deviceId, deviceOs, initialPath, showHidden, isZh, openKey]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        if (creating) {
          setCreating(false);
          setCreateError(null);
        } else if (editingPath) {
          setEditingPath(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, creating, editingPath, onClose]);

  useEffect(() => {
    if (creating) {
      requestAnimationFrame(() => newDirInputRef.current?.focus());
    }
  }, [creating]);

  useEffect(() => {
    if (editingPath) {
      requestAnimationFrame(() => {
        pathInputRef.current?.focus();
        pathInputRef.current?.select();
      });
    }
  }, [editingPath]);

  const mergedRoots = useMemo(() => {
    const out: RemoteDirectoryRoot[] = [];
    const seen = new Set<string>();
    const add = (r: RemoteDirectoryRoot) => {
      const p = r.path.trim();
      if (!p) return;
      const key = platform === "win32" || platform === "darwin" || deviceOs === "windows" ? p.toLowerCase() : p;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ label: r.label, path: p });
    };
    for (const r of roots) add(r);
    for (const r of quickPaths) add(r);
    return out;
  }, [roots, quickPaths, platform, deviceOs]);

  const crumbs = useMemo(() => buildDirectoryBreadcrumbs(currentPath, sep), [currentPath, sep]);

  const visibleEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, filter]);

  const handleCreateDir = async () => {
    const name = newDirName.trim();
    if (!name || !currentPath || createBusy) return;
    setCreateBusy(true);
    setCreateError(null);
    try {
      const res = await api.createDeviceDirectory(deviceId, currentPath, name);
      if (!res.ok || !res.path) {
        setCreateError(res.error || (isZh ? "新建文件夹失败" : "Failed to create folder"));
        return;
      }
      setCreating(false);
      setNewDirName("");
      await loadDir(res.path, showHidden, false);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : isZh ? "新建文件夹失败" : "Failed to create folder");
    } finally {
      setCreateBusy(false);
    }
  };

  const handleJumpPath = () => {
    const next = pathDraft.trim();
    setEditingPath(false);
    if (!next || next === currentPath) return;
    void loadDir(next, showHidden, false);
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? `选择 ${deviceName} 的工作目录` : `Select directory on ${deviceName}`}
      onClick={onClose}
      ref={sheet}
      className="memento-sheet-viewport directory-viewport fixed inset-0 z-[1200] flex items-end sm:items-center justify-center bg-black/50"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex flex-col w-full sm:max-w-[600px] max-h-[min(86dvh,100%)] sm:max-h-[min(78dvh,100%)] rounded-t-2xl sm:rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] shadow-2xl overflow-hidden"
        data-sheet-panel
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-3 border-b border-[var(--aurora-border)]">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex items-center justify-center h-8 w-8 rounded-lg bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] shrink-0">
              <Icon name="folder" size={16} />
            </span>
            <div className="min-w-0">
              <div className="text-[14px] font-semibold leading-tight truncate">
                {isZh ? "选择目标设备目录" : "Select Remote Directory"}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">
                <Icon name={osIconName(deviceOs, platform)} size={11} className="shrink-0 text-[var(--aurora-accent)]" />
                <span className="truncate">{deviceName}</span>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isZh ? "关闭" : "Close"}
            className="aurora-btn aurora-btn-sm aurora-btn-glass !p-0 inline-flex h-8 w-8 items-center justify-center shrink-0"
          >
            <Icon name="close" size={14} />
          </button>
        </div>

        <div key={currentPath} className="directory-body min-h-0 overflow-y-auto overscroll-contain">
        {/* Quick roots */}
        {mergedRoots.length > 0 && (
          <div className="directory-roots flex items-center gap-1.5 px-4 py-2 border-b border-[var(--aurora-border)] overflow-x-auto no-scrollbar bg-[var(--aurora-chip)]/40">
            {mergedRoots.map((r) => {
              const active =
                currentPath &&
                (platform === "win32" || platform === "darwin" || deviceOs === "windows"
                  ? currentPath.toLowerCase() === r.path.toLowerCase()
                  : currentPath === r.path);
              return (
                <button
                  key={r.path}
                  type="button"
                  onClick={() => void loadDir(r.path, showHidden, false)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium whitespace-nowrap shrink-0 border transition-colors ${
                    active
                      ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent)] text-[var(--aurora-accent)]"
                      : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)]"
                  }`}
                >
                  {r.path === homePath && <Icon name="home" size={11} />}
                  <span>{r.label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Path breadcrumb + toolbar */}
        <div className="flex items-center gap-1.5 px-4 py-2 border-b border-[var(--aurora-border)]">
          <button
            type="button"
            disabled={!parentPath || loading}
            onClick={() => parentPath && void loadDir(parentPath, showHidden, false)}
            aria-label={isZh ? "返回上一级" : "Parent directory"}
            className="aurora-btn aurora-btn-sm aurora-btn-glass !p-0 inline-flex h-8 w-8 items-center justify-center shrink-0 disabled:opacity-40"
          >
            <Icon name="arrow_up" size={14} />
          </button>

          {editingPath ? (
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              <input
                ref={pathInputRef}
                type="text"
                value={pathDraft}
                onChange={(e) => setPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleJumpPath();
                  if (e.key === "Escape") setEditingPath(false);
                }}
                placeholder={isZh ? "输入目标设备完整路径并回车…" : "Enter full path on target device…"}
                className="flex-1 min-w-0 h-8 px-2.5 rounded-lg border border-[var(--aurora-accent)] bg-[var(--aurora-chip)] text-[12px] font-mono text-[var(--aurora-fg1)] outline-none"
              />
              <button
                type="button"
                onClick={handleJumpPath}
                className="inline-flex items-center justify-center h-8 px-2.5 rounded-lg text-[12px] font-medium bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors cursor-pointer shrink-0"
              >
                {isZh ? "前往" : "Go"}
              </button>
            </div>
          ) : (
            <div
              onClick={() => {
                setPathDraft(currentPath);
                setEditingPath(true);
              }}
              className="flex items-center gap-0.5 flex-1 min-w-0 h-8 px-2 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)] overflow-x-auto no-scrollbar cursor-text"
            >
              {crumbs.length > 0 ? (
                crumbs.map((c, idx) => (
                  <span key={c.path} className="inline-flex items-center shrink-0">
                    {idx > 0 && <Icon name="chevron_right" size={11} className="text-[var(--aurora-fg4)] mx-0.5" />}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void loadDir(c.path, showHidden, false);
                      }}
                      className="px-1 py-0.5 rounded text-[12px] font-mono text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] transition-colors"
                    >
                      {c.label}
                    </button>
                  </span>
                ))
              ) : (
                <span className="text-[12px] text-[var(--aurora-fg4)] font-mono truncate">
                  {loading ? (isZh ? "正在读取目录…" : "Loading…") : currentPath || (isZh ? "主目录" : "Home")}
                </span>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowHidden((v) => !v)}
            aria-label={isZh ? "切换显示隐藏文件夹" : "Toggle hidden folders"}
            aria-pressed={showHidden}
            className={`aurora-btn aurora-btn-sm !p-0 inline-flex h-8 w-8 items-center justify-center shrink-0 ${
              showHidden ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent)] text-[var(--aurora-accent)]" : "aurora-btn-glass"
            }`}
          >
            <Icon name="eye" size={14} />
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => void loadDir(currentPath, showHidden, false)}
            aria-label={isZh ? "刷新目录" : "Refresh"}
            className="aurora-btn aurora-btn-sm aurora-btn-glass !p-0 inline-flex h-8 w-8 items-center justify-center shrink-0 disabled:opacity-40"
          >
            <Icon name="refresh" size={14} className={loading ? "animate-spin" : ""} />
          </button>
        </div>

        {/* Search + New Folder */}
        <div className="flex flex-col gap-2 px-4 py-2 border-b border-[var(--aurora-border)]">
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5 flex-1 min-w-0 h-8 px-2.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)]">
              <Icon name="search" size={13} className="text-[var(--aurora-fg4)] shrink-0" />
              <input
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={isZh ? "筛选当前文件夹…" : "Filter folders…"}
                className="flex-1 min-w-0 bg-transparent border-none outline-none text-[12px] text-[var(--aurora-fg1)] placeholder:text-[var(--aurora-fg4)]"
              />
              {filter && (
                <button
                  type="button"
                  onClick={() => setFilter("")}
                  aria-label={isZh ? "清空筛选" : "Clear filter"}
                  className="text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)]"
                >
                  <Icon name="close" size={12} />
                </button>
              )}
            </div>
            <button
              type="button"
              disabled={!currentPath || loading}
              onClick={() => {
                setCreating((v) => !v);
                setCreateError(null);
              }}
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[12px] font-medium border transition-colors shrink-0 disabled:opacity-40 ${
                creating
                  ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent)] text-[var(--aurora-accent)]"
                  : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] text-[var(--aurora-fg1)] hover:border-[var(--aurora-accent)]"
              }`}
            >
              <Icon name="plus" size={13} />
              <span>{isZh ? "新建文件夹" : "New Folder"}</span>
            </button>
          </div>

          {creating && (
            <div className="flex flex-col gap-1.5 p-2.5 rounded-xl border border-[var(--aurora-accent)]/50 bg-[var(--aurora-accent-soft)]/40">
              <div className="flex items-center gap-1.5">
                <input
                  ref={newDirInputRef}
                  type="text"
                  value={newDirName}
                  disabled={createBusy}
                  onChange={(e) => {
                    setNewDirName(e.target.value);
                    if (createError) setCreateError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleCreateDir();
                    if (e.key === "Escape") {
                      setCreating(false);
                      setCreateError(null);
                    }
                  }}
                  placeholder={isZh ? "输入新文件夹名称（创建后自动进入）…" : "New folder name…"}
                  className="flex-1 min-w-0 h-8 px-2.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[12px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
                />
                <button
                  type="button"
                  disabled={!newDirName.trim() || createBusy}
                  onClick={() => void handleCreateDir()}
                  className="inline-flex items-center justify-center h-8 px-3 rounded-lg text-[12px] font-medium bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] disabled:opacity-50 disabled:hover:bg-[var(--aurora-send-bg)] transition-colors cursor-pointer shrink-0"
                >
                  {createBusy ? (isZh ? "创建中…" : "Creating…") : isZh ? "创建并进入" : "Create"}
                </button>
                <button
                  type="button"
                  disabled={createBusy}
                  onClick={() => {
                    setCreating(false);
                    setCreateError(null);
                  }}
                  className="inline-flex items-center justify-center h-8 px-2.5 rounded-lg text-[12px] border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg2)] shrink-0"
                >
                  {isZh ? "取消" : "Cancel"}
                </button>
              </div>
              {createError && (
                <div className="flex items-center gap-1 text-[11px] text-[var(--aurora-danger)]">
                  <Icon name="alert" size={12} className="shrink-0" />
                  <span>{createError}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Directory list */}
        <div className="directory-list min-h-[min(220px,32dvh)] px-2 py-2">
          {error ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-10 px-4 text-center">
              <Icon name="alert" size={24} className="text-[var(--aurora-danger)]" />
              <div className="text-[13px] text-[var(--aurora-fg2)] break-all">{error}</div>
              <div className="flex items-center gap-2">
                {homePath && (
                  <button
                    type="button"
                    onClick={() => void loadDir(homePath, showHidden, false)}
                    className="h-8 px-3 rounded-lg text-[12px] font-medium border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-[var(--aurora-fg1)]"
                  >
                    {isZh ? "回到主目录" : "Go to Home"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void loadDir(currentPath || initialPath, showHidden, false)}
                  className="h-8 px-3 rounded-lg text-[12px] font-medium bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors cursor-pointer"
                >
                  {isZh ? "重试" : "Retry"}
                </button>
              </div>
            </div>
          ) : loading && entries.length === 0 ? (
            <div className="flex flex-col gap-1.5 px-2 py-2">
              {Array.from({ length: 6 }).map((_, idx) => (
                <div key={idx} className="h-9 rounded-lg bg-[var(--aurora-chip)] animate-pulse" />
              ))}
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 py-12 px-4 text-center text-[var(--aurora-fg3)]">
              <Icon name="folder" size={24} className="opacity-40" />
              <div className="text-[13px]">
                {filter
                  ? isZh
                    ? "没有匹配的文件夹"
                    : "No matching folders"
                  : isZh
                    ? "该目录暂无子文件夹"
                    : "No subfolders here"}
              </div>
              <div className="text-[11px] text-[var(--aurora-fg4)]">
                {isZh ? "可直接点击右下角「选择此目录」，或点上方「新建文件夹」" : 'Click "Select This Folder" below or create a new folder above'}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {visibleEntries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => void loadDir(entry.path, showHidden, false)}
                  className="flex items-center justify-between gap-2 w-full px-3 py-2 rounded-lg text-left hover:bg-[var(--aurora-chip)] active:bg-[var(--aurora-accent-soft)] transition-colors group"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Icon name="folder" size={15} className="text-[var(--aurora-accent)] shrink-0" />
                    <span className="text-[13px] text-[var(--aurora-fg1)] truncate">{entry.name}</span>
                    {entry.has_git && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] shrink-0">
                        Git
                      </span>
                    )}
                  </div>
                  <Icon name="chevron_right" size={14} className="text-[var(--aurora-fg4)] group-hover:text-[var(--aurora-fg2)] shrink-0" />
                </button>
              ))}
              {truncated && (
                <div className="px-3 py-2 text-[11px] text-[var(--aurora-fg4)] text-center">
                  {isZh ? "仅展示前 400 个子目录，可点击路径栏直接输入完整路径跳转" : "Showing first 400 folders. Click the path bar to jump directly."}
                </div>
              )}
            </div>
          )}
        </div>

        </div>

        {/* Footer */}
        <div className="directory-footer flex shrink-0 flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-4 py-3 border-t border-[var(--aurora-border)] bg-[var(--aurora-chip)]/35">
          <div className="min-w-0 flex-1">
            <div className="text-[10px] uppercase tracking-wide text-[var(--aurora-fg4)]">
              {isZh ? "当前将选中的目录" : "Selected folder"}
            </div>
            <div className="text-[12px] font-mono text-[var(--aurora-fg1)] truncate mt-0.5">
              {currentPath || "—"}
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="h-8 px-3.5 rounded-lg text-[12px] font-medium border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)]"
            >
              {isZh ? "取消" : "Cancel"}
            </button>
            <button
              type="button"
              disabled={!currentPath || loading}
              onClick={() => {
                if (!currentPath) return;
                onSelect(currentPath);
                onClose();
              }}
              className="inline-flex items-center gap-1.5 h-8 px-4 rounded-lg text-[12px] font-medium bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] disabled:opacity-45 disabled:hover:bg-[var(--aurora-send-bg)] transition-colors cursor-pointer"
            >
              <Icon name="check" size={13} />
              <span>{isZh ? "选择此目录" : "Select This Folder"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
