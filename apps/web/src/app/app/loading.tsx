import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function AppDashboardLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 py-2 pb-12"
    >
      {/* TopBar */}
      <div className="hidden md:flex flex-col gap-2 py-1">
        <Skeleton width={160} height={24} radius={8} />
        <Skeleton width="42%" height={13} radius={6} />
      </div>

      {/* Quick ask command card */}
      <Glass padding={18} radius={16} className="min-w-0 flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <Skeleton width={30} height={30} radius={8} style={{ flexShrink: 0 }} />
          <div className="flex flex-col gap-1.5 flex-1 min-w-0">
            <Skeleton width="38%" height={15} radius={6} />
            <Skeleton width="62%" height={12} radius={6} />
          </div>
        </div>
        <Skeleton height={44} radius={11} />
      </Glass>

      {/* 4 KPI cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 min-w-0">
        {[0, 1, 2, 3].map((card) => (
          <Glass key={card} padding="14px 16px" radius={14} className="flex flex-col gap-2">
            <Skeleton width="48%" height={12} radius={6} />
            <Skeleton width="42%" height={26} radius={8} />
            <Skeleton width="64%" height={11} radius={6} />
          </Glass>
        ))}
      </div>

      {/* Activity + recent conversations */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 min-w-0">
        <Glass padding={18} radius={18} className="lg:col-span-2 min-w-0 flex flex-col gap-3">
          <Skeleton width={132} height={15} radius={6} />
          <Skeleton height={180} radius={12} />
        </Glass>
        <Glass padding={18} radius={18} className="min-w-0 flex flex-col gap-3">
          <Skeleton width={112} height={15} radius={6} />
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="flex items-center gap-2.5">
              <Skeleton width={26} height={26} radius={8} style={{ flexShrink: 0 }} />
              <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                <Skeleton width="78%" height={13} radius={6} />
                <Skeleton width="48%" height={11} radius={6} />
              </div>
            </div>
          ))}
        </Glass>
      </div>
    </div>
  );
}
