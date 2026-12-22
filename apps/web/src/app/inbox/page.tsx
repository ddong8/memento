import type { Metadata } from "next";
import { Suspense } from "react";
import { Glass, Skeleton } from "@/components/aurora/primitives";
import InboxClient from "./InboxClient";

export const metadata: Metadata = {
  title: "工作待办 - Memento",
  description: "跟进自动提取的待办事项、跨设备提醒与知识资产入口",
};

function InboxSkeleton() {
  return (
    <div aria-busy="true" className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden space-y-3 py-2">
      <Skeleton width={150} height={24} radius={8} />
      {[0, 1, 2, 3].map((i) => (
        <Glass key={i} padding={16} radius={16} className="space-y-2">
          <Skeleton width="52%" height={15} radius={6} />
          <Skeleton width="80%" height={12} radius={6} />
        </Glass>
      ))}
    </div>
  );
}

export default function InboxPage() {
  return (
    <Suspense fallback={<InboxSkeleton />}>
      <InboxClient />
    </Suspense>
  );
}
