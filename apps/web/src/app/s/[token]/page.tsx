import type { Metadata } from "next";
import { buildShareMetadata } from "@/components/share/metadata";
import { SharedPageClient } from "@/components/share/SharedPageClient";

export type {
  ConversationShareData,
  SharedConversationItem,
  SharedTurn,
} from "@/components/share/types";

/**
 * Server Component entry for `/s/[token]`.
 *
 * - Generates SSR OpenGraph & Twitter metadata via `generateMetadata` (`?peek=1`).
 * - Mounts `<SharedPageClient />`, which composes:
 *   `SharedHeaderBar` (`MementoMark`, `toggleTheme`, `buildSharedConversationsMarkdown`),
 *   `SharedConversationView` (`SharedImagesGrid`, `SharedAttachmentsList`, `shareMediaFile`),
 *   `SharedTimelineView`, and `SharedDailyView` / `SharedMemoryView`.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ token: string }>;
}): Promise<Metadata> {
  const { token } = await params;
  return buildShareMetadata(token);
}

export default async function PublicSharePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  return (
    <div className="min-h-dvh bg-[var(--aurora-bg)] text-[var(--aurora-fg1)]">
      <SharedPageClient token={token} />
    </div>
  );
}
