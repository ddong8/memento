import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function PlanDetailLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-4xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 py-2 pb-16"
    >
      {/* TopBar */}
      <div className="flex flex-wrap items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-2 flex-1 min-w-0 basis-[200px]">
          <Skeleton width="54%" height={24} radius={8} />
          <Skeleton width="38%" height={13} radius={6} />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton width={76} height={32} radius={10} />
          <Skeleton width={88} height={32} radius={10} />
        </div>
      </div>

      {/* Goal card */}
      <Glass padding={18} radius={16} className="min-w-0 flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Skeleton width={70} height={22} radius={999} />
          <Skeleton width={180} height={14} radius={6} />
        </div>
        <Skeleton width="92%" height={14} radius={6} />
        <Skeleton width="76%" height={14} radius={6} />
      </Glass>

      {/* Roster */}
      <Glass padding={18} radius={16} className="min-w-0 flex flex-col gap-3">
        <Skeleton width={120} height={15} radius={6} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <Skeleton height={58} radius={12} />
          <Skeleton height={58} radius={12} />
        </div>
      </Glass>

      {/* Stages */}
      {[0, 1].map((stage) => (
        <Glass key={stage} padding={18} radius={16} className="min-w-0 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <Skeleton width="46%" height={15} radius={6} />
            <Skeleton width={64} height={20} radius={999} />
          </div>
          <Skeleton width="88%" height={13} radius={6} />
          <Skeleton width="64%" height={13} radius={6} />
        </Glass>
      ))}
    </div>
  );
}
