import type { Metadata } from "next";
import { Suspense } from "react";
import PlansClient from "./PlansClient";
import PlansLoading from "./loading";

export const metadata: Metadata = {
  title: "协作任务 - Memento",
  description: "创建并调度跨设备多智能体协作计划，按实时额度自动分配执行节点",
};

export default function PlansPage() {
  return (
    <Suspense fallback={<PlansLoading />}>
      <PlansClient />
    </Suspense>
  );
}
