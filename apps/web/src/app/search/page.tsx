import type { Metadata } from "next";
import { redirect } from "next/navigation";

export const metadata: Metadata = {
  title: "全局检索 - Memento",
  description: "跨设备、跨 AI 工具的混合语义与全文检索",
};

export default async function SearchPage({
  searchParams,
}: {
  searchParams?: Promise<{ q?: string | string[] }>;
}) {
  const resolved = searchParams ? await searchParams : undefined;
  const rawQ = Array.isArray(resolved?.q) ? resolved.q[0] : resolved?.q;
  const trimmed = typeof rawQ === "string" ? rawQ.trim() : "";
  redirect(trimmed ? `/ask?q=${encodeURIComponent(trimmed)}` : "/ask");
}
