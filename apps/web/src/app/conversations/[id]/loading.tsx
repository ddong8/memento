import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function ConversationDetailLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-4xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 py-2 pb-12"
    >
      {/* Header row */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <Skeleton width={32} height={32} radius={8} style={{ flexShrink: 0 }} />
          <Skeleton width="54%" height={24} radius={8} />
        </div>
        <Skeleton width={76} height={32} radius={10} style={{ flexShrink: 0 }} />
      </div>

      {/* Metadata chips */}
      <div className="flex items-center gap-2 flex-wrap">
        <Skeleton width={78} height={22} radius={999} />
        <Skeleton width={92} height={22} radius={999} />
        <Skeleton width={136} height={22} radius={999} />
      </div>

      {/* Message stream */}
      <div className="flex flex-col gap-3 pt-1">
        {[0, 1, 2, 3].map((row) => (
          <Glass key={row} padding={16} radius={16} className="min-w-0 flex flex-col gap-2.5">
            <div className="flex items-center gap-2">
              <Skeleton width={56} height={18} radius={999} />
              <Skeleton width={88} height={12} radius={6} />
            </div>
            <Skeleton width="92%" height={14} radius={6} />
            <Skeleton width={`${64 + (row % 3) * 11}%`} height={14} radius={6} />
          </Glass>
        ))}
      </div>
    </div>
  );
}
