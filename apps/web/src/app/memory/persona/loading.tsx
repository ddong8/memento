import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function PersonaLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full h-full min-h-[70dvh] min-w-0 overflow-x-hidden p-3 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-4"
      style={{ background: "var(--aurora-bg)" }}
    >
      {/* Left digital twin stage */}
      <Glass
        padding={20}
        radius={20}
        className="lg:col-span-5 min-w-0 flex flex-col justify-between gap-5 min-h-[280px] lg:min-h-[560px]"
      >
        <div className="flex items-center justify-between gap-3 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <Skeleton width={36} height={36} radius={12} />
            <div className="flex flex-col gap-1.5 flex-1 min-w-0">
              <Skeleton width="52%" height={18} radius={7} />
              <Skeleton width="70%" height={12} radius={6} />
            </div>
          </div>
          <Skeleton width={68} height={28} radius={999} />
        </div>
        <div className="flex-1 flex flex-col items-center justify-center gap-4 py-6">
          <Skeleton width={160} height={160} radius={999} />
          <Skeleton width="48%" height={14} radius={7} />
        </div>
        <div className="grid grid-cols-3 gap-2.5">
          <Skeleton height={52} radius={12} />
          <Skeleton height={52} radius={12} />
          <Skeleton height={52} radius={12} />
        </div>
      </Glass>

      {/* Right persona chapters & rules panel */}
      <Glass padding={20} radius={20} className="lg:col-span-7 min-w-0 flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <Skeleton width={164} height={22} radius={8} />
          <div className="flex items-center gap-2">
            <Skeleton width={76} height={30} radius={10} />
            <Skeleton width={88} height={30} radius={10} />
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {[0, 1, 2, 3, 4, 5].map((tab) => (
            <Skeleton key={tab} width={72} height={28} radius={999} />
          ))}
        </div>
        <div className="flex flex-col gap-3">
          {[0, 1, 2, 3].map((card) => (
            <div
              key={card}
              className="p-4 rounded-xl border flex flex-col gap-2.5 min-w-0"
              style={{
                borderColor: "var(--aurora-border)",
                background: "var(--aurora-surface-mute)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <Skeleton width="38%" height={15} radius={6} />
                <Skeleton width={52} height={18} radius={999} />
              </div>
              <Skeleton width="92%" height={12} radius={6} />
              <Skeleton width="76%" height={12} radius={6} />
            </div>
          ))}
        </div>
      </Glass>
    </div>
  );
}
