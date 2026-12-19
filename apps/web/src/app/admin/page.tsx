import type { Metadata } from "next";
import { Suspense } from "react";
import AdminClient from "./AdminClient";
import AdminLoading from "./loading";

export const metadata: Metadata = {
  title: "管理后台 - Memento",
  description: "管理租户成员、邀请码、配额策略、运行监控与系统审计日志",
};

export default function AdminPage() {
  return (
    <Suspense fallback={<AdminLoading />}>
      <AdminClient />
    </Suspense>
  );
}
