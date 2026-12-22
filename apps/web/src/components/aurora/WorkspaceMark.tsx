import { Icon } from "./Icon";
import { MementoMark } from "./MementoMark";

/** Device → Memento → memory motif for new conversations. */
export function WorkspaceMark() {
  return (
    <div className="workspace-mark" aria-hidden="true">
      <svg viewBox="0 0 260 80" fill="none">
        <g stroke="currentColor" strokeWidth="1">
          <path d="M24 40h212" />
          <path d="M52 12h25c18 0 16 28 36 28m34 0c20 0 18 28 36 28h25" />
          <path d="M52 68h25c18 0 16-28 36-28m34 0c20 0 18-28 36-28h25" strokeDasharray="3 4" />
        </g>
        {[52, 208].map(x => <g key={x} fill="currentColor"><circle cx={x} cy="12" r="2.5" /><circle cx={x} cy="68" r="2.5" /></g>)}
      </svg>
      <span><Icon name="terminal" size={16} /></span>
      <div className="workspace-mark-emblem" style={{ borderRadius: 15 }}>
        <MementoMark size={54} radius={15} />
      </div>
      <span><Icon name="layers" size={16} /></span>
    </div>
  );
}
