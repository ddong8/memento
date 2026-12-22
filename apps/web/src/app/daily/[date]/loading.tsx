import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function DailyDetailLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-4xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 py-2 pb-12"
    >
      {/* TopBar */}
      <div className="flex flex-wrap items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-2 flex-1 min-w-0 basis-[200px]">
          <Skeleton width={152} height={24} radius={8} />
          <Skeleton width="56%" height={13} radius={6} />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton width={76} height={32} radius={10} />
          <Skeleton width={96} height={32} radius={10} />
        </div>
      </div>

      {/* AI summary card */}
      <Glass padding={20} radius={20} className="min-w-0 flex flex-col gap-3">
        <Skeleton width={96} height={22} radius={999} />
        <Skeleton width="94%" height={14} radius={6} />
        <Skeleton width="84%" height={14} radius={6} />
        <Skeleton width="68%" height={14} radius={6} />
      </Glass>

      {/* Breakdown cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 min-w-0">
        {[0, 1].map((card) => (
          <Glass key={card} padding={18} radius={18} className="min-w-0 flex flex-col gap-3">
            <Skeleton width="46%" height={15} radius={6} />
            <Skeleton width="90%" height={13} radius={6} />
            <Skeleton width="76%" height={13} radius={6} />
            <Skeleton width="62%" height={13} radius={6} />
          </Glass>
        ))}
      </div>
    </div>
  );
}
