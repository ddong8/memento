"use client";

import { useState } from "react";

import { Btn } from "@/components/aurora/primitives";
import { useI18n } from "@/lib/i18n";

/** Plain-text editor for the resident profile draft. */
export function ProfileEditor({
  initial,
  onSave,
  onCancel,
  busy,
}: {
  initial: string;
  onSave: (content: string) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initial);
  return (
    <div className="flex flex-col gap-3">
      <textarea
        value={value}
        onChange={(e) => setValue(e.target.value)}
        rows={Math.min(16, Math.max(6, value.split("\n").length + 2))}
        className="w-full font-mono text-xs leading-relaxed p-4 rounded-2xl border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] focus:outline-hidden focus:border-[var(--aurora-accent)] resize-y"
      />
      <div className="flex gap-2 justify-end flex-wrap">
        <Btn variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          {t.persona.cancel}
        </Btn>
        <Btn
          size="sm"
          icon="check"
          onClick={() => onSave(value)}
          disabled={busy || !value.trim()}
        >
          {t.persona.save}
        </Btn>
      </div>
    </div>
  );
}
