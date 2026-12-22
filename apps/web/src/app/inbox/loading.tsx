import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function InboxLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-5 py-2 pb-12"
    >
      {/* TopBar */}
      <div className="hidden md:block py-1">
        <Skeleton width={148} height={24} radius={8} />
      </div>

      {/* TodoPanel placeholder */}
      <Glass padding={18} radius={18} className="min-w-0 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <Skeleton width={140} height={16} radius={6} />
          <Skeleton width={68} height={28} radius={8} />
        </div>
        {[0, 1, 2, 3].map((row) => (
          <div key={row} className="flex items-start gap-2.5 py-1">
            <Skeleton width={16} height={16} radius={4} style={{ flexShrink: 0 }} />
            <div className="flex-1 min-w-0 flex flex-col gap-1.5">
              <Skeleton width={`${62 + (row % 3) * 11}%`} height={14} radius={6} />
              <Skeleton width="38%" height={11} radius={6} />
            </div>
          </div>
        ))}
      </Glass>

      {/* ScheduledTasksPanel placeholder */}
      <Glass padding={18} radius={20} className="min-w-0 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col gap-1.5 flex-1 min-w-0">
            <Skeleton width={110} height={16} radius={6} />
            <Skeleton width="56%" height={12} radius={6} />
          </div>
          <Skeleton width={68} height={30} radius={8} />
        </div>
        {[0, 1].map((item) => (
          <div
            key={item}
            className="pt-3 flex flex-col gap-2"
            style={{ borderTop: "1px solid var(--aurora-border)" }}
          >
            <Skeleton width="44%" height={14} radius={6} />
            <Skeleton width="82%" height={12} radius={6} />
          </div>
        ))}
      </Glass>
    </div>
  );
}
