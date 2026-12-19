import type { Metadata } from "next";
import { Suspense } from "react";
import DailyClient from "./DailyClient";
import DailyLoading from "./loading";

export const metadata: Metadata = {
  title: "作息节律 - Memento",
  description: "回顾每日 AI 协作日报、活跃时段分布与跨设备工作脉络",
};

export default function DailyPage() {
  return (
    <Suspense fallback={<DailyLoading />}>
      <DailyClient />
    </Suspense>
  );
}
