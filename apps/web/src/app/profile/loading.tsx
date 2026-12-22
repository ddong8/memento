import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function ProfileLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 py-2 pb-12"
    >
      {/* Header */}
      <div className="hidden md:flex flex-col gap-2 py-1">
        <Skeleton width={152} height={24} radius={8} />
        <Skeleton width="44%" height={13} radius={6} />
      </div>

      {/* Profile tabs */}
      <div
        className="flex items-center gap-2 overflow-x-auto pb-3 border-b"
        style={{ borderColor: "var(--aurora-border)" }}
      >
        {[0, 1, 2, 3, 4, 5, 6].map((tab) => (
          <Skeleton key={tab} width={84} height={32} radius={10} style={{ flexShrink: 0 }} />
        ))}
      </div>

      {/* Main settings panels */}
      <Glass padding={20} radius={20} className="min-w-0 flex flex-col gap-4">
        <div className="flex items-center gap-3.5">
          <Skeleton width={56} height={56} radius={999} style={{ flexShrink: 0 }} />
          <div className="flex-1 min-w-0 flex flex-col gap-2">
            <Skeleton width="34%" height={16} radius={6} />
            <Skeleton width="52%" height={12} radius={6} />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Skeleton height={42} radius={10} />
          <Skeleton height={42} radius={10} />
        </div>
      </Glass>

      <Glass padding={20} radius={20} className="min-w-0 flex flex-col gap-3">
        <Skeleton width={140} height={16} radius={6} />
        <Skeleton width="76%" height={13} radius={6} />
        <Skeleton height={86} radius={14} />
      </Glass>
    </div>
  );
}
