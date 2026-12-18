"use client";

import { Icon } from "@/components/aurora/Icon";
import { WorkspaceMark } from "@/components/aurora/WorkspaceMark";
import { useI18n } from "@/lib/i18n";

export function insertShortcut(draft: string, prompt: string) {
  if (draft.trimEnd().endsWith(prompt)) return draft;
  return draft ? draft + (draft.endsWith("\n") ? "" : "\n") + prompt : prompt;
}

export function AskEmptyState({ onPick }: { onPick: (question: string) => void }) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const actions = [
    { icon: "code", title: zh ? "检查代码" : "Review changes", prompt: t.ask.sugGitStatus },
    { icon: "activity", title: zh ? "排查端口" : "Inspect ports", prompt: t.ask.sugPorts },
    { icon: "devices", title: zh ? "查看设备" : "Check devices", prompt: t.ask.sugDevices },
    { icon: "file_text", title: zh ? "整理日报" : "Daily recap", prompt: t.ask.sugRecentSummary },
  ] as const;
  return (
    <section className="ask-start" aria-label={t.ask.quickSuggestions}>
      <WorkspaceMark />
      <h2>{zh ? "今天想完成什么？" : "What would you like to do?"}</h2>
      <p>{zh ? "选择快捷指令，编辑后发送" : "Choose a shortcut, then edit and send"}</p>
      <div className="ask-shortcuts">
        {actions.map(({ icon, title, prompt }) => (
          <button key={icon} type="button" onClick={() => onPick(prompt)}>
            <span className="ask-shortcut-icon"><Icon name={icon} size={18} /></span>
            <span className="min-w-0"><strong>{title}</strong><span>{prompt}</span></span>
            <Icon name="arrow_right" size={15} className="ask-shortcut-arrow" />
          </button>
        ))}
      </div>
    </section>
  );
}
