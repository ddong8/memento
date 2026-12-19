import type { Metadata } from "next";
import { Suspense } from "react";
import { Skeleton } from "@/components/aurora/primitives";
import SearchClient from "./SearchClient";

export const metadata: Metadata = {
  title: "全局检索 - Memento",
  description: "跨设备、跨 AI 工具的混合语义与全文检索",
};

function SearchSkeleton() {
  return (
    <div aria-busy="true" className="w-full max-w-5xl mx-auto min-w-0 overflow-x-hidden py-4 space-y-4">
      <Skeleton width={160} height={24} radius={8} />
      <Skeleton width="100%" height={42} radius={12} />
      <Skeleton width="100%" height={120} radius={18} />
    </div>
  );
}

export default function SearchPage() {
  return (
    <Suspense fallback={<SearchSkeleton />}>
      <SearchClient />
    </Suspense>
  );
}
