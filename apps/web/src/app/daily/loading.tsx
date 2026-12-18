import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function DailyLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-5xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 pb-12"
    >
      {/* TopBar */}
      <div className="flex flex-wrap items-center justify-between gap-3 py-2">
        <div className="flex flex-col gap-2 min-w-0 flex-1 basis-[200px]">
          <Skeleton width={148} height={24} radius={8} />
          <Skeleton width="52%" height={13} radius={6} />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton width={88} height={32} radius={10} />
          <Skeleton width={88} height={32} radius={10} />
        </div>
      </div>

      {/* Month summary stats */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
        {[0, 1, 2].map((card) => (
          <Glass key={card} padding="14px 16px" radius={14} className="flex flex-col gap-2">
            <Skeleton width="42%" height={12} radius={6} />
            <Skeleton width="36%" height={26} radius={8} />
            <Skeleton width="58%" height={11} radius={6} />
          </Glass>
        ))}
      </div>

      {/* Calendar month grid */}
      <Glass padding={18} radius={18} className="min-w-0 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <Skeleton width={132} height={18} radius={7} />
          <div className="flex items-center gap-2">
            <Skeleton width={30} height={30} radius={8} />
            <Skeleton width={30} height={30} radius={8} />
          </div>
        </div>
        <div className="grid grid-cols-7 gap-2">
          {Array.from({ length: 35 }).map((_, cell) => (
            <Skeleton key={cell} height={54} radius={10} />
          ))}
        </div>
      </Glass>
    </div>
  );
}
