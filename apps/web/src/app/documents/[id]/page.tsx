import { use } from "react";
import type { Metadata } from "next";
import { DocumentViewClient } from "@/components/documents/DocumentViewClient";

/**
 * Server Component shell for `/documents/[id]`.
 * Interactive rendering, passage anchoring, and lazy syntax highlighting
 * (`dynamic(() => import("@/components/viewers/ConfigViewer"), { ssr: false })`)
 * live inside `<DocumentViewClient />`.
 */
export const metadata: Metadata = {
  title: "文档详情 - Memento",
  description: "查看 Memento 同步归档的文档正文、AI 摘要、反向链接与元数据",
};

export default function DocumentPage({
  params,
}: {
  params?: Promise<{ id: string }>;
}) {
  const resolved = params ? use(params) : undefined;
  return (
    <article className="max-w-4xl mx-auto">
      <DocumentViewClient docId={resolved?.id} />
    </article>
  );
}
