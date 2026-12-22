"use client";

// ⌘/ (Ctrl+/ elsewhere): the AI 执事 page's keyboard shortcuts.
import { useSheetViewport } from "@/hooks/useSheetViewport";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";

export const ASK_SHORTCUTS: readonly { keys: string[]; zh: string; en: string }[] = [
  { keys: ["Mod", "K"], zh: "聚焦输入框（历史打开时搜索历史）", en: "Focus the input (search history when open)" },
  { keys: ["Mod", "Shift", "O"], zh: "新建对话", en: "New conversation" },
  { keys: ["Mod", "Shift", "H"], zh: "历史对话", en: "Conversation history" },
  { keys: ["Mod", "J"], zh: "打开终端", en: "Open the terminal" },
  { keys: ["Mod", "Shift", "G"], zh: "代码改动、提交与 PR", en: "Changes, commit and PRs" },
  { keys: ["Mod", "Shift", "A"], zh: "切换权限模式", en: "Cycle permission mode" },
  { keys: ["Mod", "."], zh: "停止运行", en: "Stop the run" },
  { keys: ["Mod", "Shift", "E"], zh: "导出为 Markdown", en: "Export as Markdown" },
  { keys: ["Mod", "/"], zh: "快捷键一览", en: "Keyboard shortcuts" },
];

export function keyLabel(k: string, isMac: boolean): string {
  if (k === "Mod") return isMac ? "⌘" : "Ctrl";
  if (k === "Shift") return isMac ? "⇧" : "Shift";
  return k;
}

export function ShortcutsDialog({ open, onClose, isZh }: { open: boolean; onClose: () => void; isZh: boolean }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  const sheet = useSheetViewport(open);
  useMobileOverlay(open);
  useDialogFocusTrap(sheet, open);
  if (!open) return null;
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const dialogNode = (
    <div ref={sheet} className="memento-sheet-viewport fixed inset-0 z-[95] flex items-end sm:items-center justify-center app-region-no-drag" role="dialog" aria-modal="true" data-testid="shortcuts-dialog">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] shadow-2xl px-4 pt-3 pb-4 sm:p-4 max-h-[min(85dvh,100%)] flex flex-col"
        data-sheet-panel
      >
        <div className="sm:hidden flex justify-center pb-2">
          <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
        </div>
        <div className="flex items-center gap-2 mb-2.5">
          <Icon name="command" size={15} style={{ color: "var(--aurora-accent)" }} />
          <div className="text-[14px] font-semibold text-[var(--aurora-fg1)] flex-1">{isZh ? "快捷键" : "Keyboard shortcuts"}</div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 -mr-1.5 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
            aria-label={isZh ? "关闭" : "Close"}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="flex flex-col divide-y divide-[var(--aurora-border)] overflow-y-auto overscroll-contain">
          {ASK_SHORTCUTS.map((s) => (
            <div key={s.keys.join("+")} className="flex items-center gap-3 py-2.5 sm:py-2">
              <span className="flex-1 text-[12.5px] text-[var(--aurora-fg2)]">{isZh ? s.zh : s.en}</span>
              <span className="flex items-center gap-1 shrink-0">
                {s.keys.map((k) => (
                  <kbd key={k} className="min-w-[22px] text-center px-1.5 py-0.5 rounded-md border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-[11px] font-mono text-[var(--aurora-fg1)]">
                    {keyLabel(k, isMac)}
                  </kbd>
                ))}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialogNode, document.body) : dialogNode;
}
