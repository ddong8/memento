import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function MemoryLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full h-full min-h-[70dvh] min-w-0 overflow-x-hidden p-3 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-4"
      style={{ background: "var(--aurora-bg)" }}
    >
      {/* Left 3D galaxy stage placeholder */}
      <Glass
        padding={20}
        radius={20}
        className="lg:col-span-5 min-w-0 flex flex-col justify-between gap-4 min-h-[260px] lg:min-h-[540px]"
      >
        <div className="flex items-center justify-between gap-3 min-w-0">
          <div className="flex flex-col gap-2 flex-1 min-w-0">
            <Skeleton width="46%" height={20} radius={8} />
            <Skeleton width="72%" height={12} radius={6} />
          </div>
          <Skeleton width={76} height={28} radius={999} />
        </div>
        <div className="flex-1 flex items-center justify-center py-6">
          <Skeleton width={168} height={168} radius={999} />
        </div>
        <div className="grid grid-cols-3 gap-2.5 min-w-0">
          <Skeleton height={54} radius={12} />
          <Skeleton height={54} radius={12} />
          <Skeleton height={54} radius={12} />
        </div>
      </Glass>

      {/* Right knowledge tree / entity detail panel */}
      <Glass padding={20} radius={20} className="lg:col-span-7 min-w-0 flex flex-col gap-4">
        <div className="flex items-center gap-2 flex-wrap">
          <Skeleton width={82} height={30} radius={10} />
          <Skeleton width={82} height={30} radius={10} />
          <Skeleton width={82} height={30} radius={10} />
          <Skeleton width={82} height={30} radius={10} />
        </div>
        <Skeleton height={38} radius={12} />
        <div className="flex flex-col gap-3">
          {[0, 1, 2, 3, 4].map((row) => (
            <div
              key={row}
              className="p-3.5 rounded-xl border flex flex-col gap-2 min-w-0"
              style={{
                borderColor: "var(--aurora-border)",
                background: "var(--aurora-surface-mute)",
              }}
            >
              <div className="flex items-center justify-between gap-3">
                <Skeleton width={row % 2 === 0 ? "42%" : "56%"} height={15} radius={6} />
                <Skeleton width={56} height={18} radius={999} />
              </div>
              <Skeleton width="88%" height={12} radius={6} />
            </div>
          ))}
        </div>
      </Glass>
    </div>
  );
}
