import type { Metadata } from "next";

interface PublicShareMetaPreview {
  kind: "timeline" | "daily" | "memory" | "conversation";
  target_id: string;
  title: string | null;
  owner_name: string;
  view_count: number;
  directed: boolean;
}

const KIND_LABELS: Record<string, string> = {
  conversation: "对话分享",
  timeline: "项目时间线",
  daily: "每日工作日报",
  memory: "知识图谱",
};

const VALID_SHARE_TOKEN_RE = /^[a-z2-7]{12,64}$/i;

async function fetchPublicShareMeta(token: string): Promise<PublicShareMetaPreview | null> {
  if (!VALID_SHARE_TOKEN_RE.test(token)) return null;
  const candidates = [
    process.env.MEMENTO_INTERNAL_API_URL,
    "http://api-ts:8000",
    "http://127.0.0.1:8000",
  ].filter((u): u is string => Boolean(u && u.trim()));

  for (const base of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1400);
      const res = await fetch(`${base.replace(/\/+$/, "")}/api/share/public/${encodeURIComponent(token)}?peek=1`, {
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
        return null;
      }
      if (res.ok) {
        return (await res.json()) as PublicShareMetaPreview;
      }
    } catch {
      // Try next internal endpoint
    }
  }
  return null;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ token: string }>;
}): Promise<Metadata> {
  const { token } = await params;
  const meta = await fetchPublicShareMeta(token);

  if (!meta) {
    return {
      title: "Memento 分享内容",
      description: "来自 Memento 数字大脑的精选内容分享",
      openGraph: {
        title: "Memento 分享内容",
        description: "来自 Memento 数字大脑的精选内容分享",
        type: "article",
        siteName: "Memento",
        images: [{ url: "/memento-artwork-512.png?v=2", width: 512, height: 512, alt: "Memento" }],
      },
      robots: { index: false, follow: false },
    };
  }

  const kindLabel = KIND_LABELS[meta.kind] || "内容分享";
  const displayTitle = (meta.title || "").trim() || `Memento ${kindLabel}`;
  const fullTitle = `${displayTitle} · Memento`;
  const description = meta.owner_name
    ? `由 ${meta.owner_name} 通过 Memento 分享的${kindLabel}`
    : `来自 Memento 的${kindLabel}`;

  return {
    title: fullTitle,
    description,
    openGraph: {
      title: displayTitle,
      description,
      type: "article",
      siteName: "Memento",
      images: [{ url: "/memento-artwork-512.png?v=2", width: 512, height: 512, alt: displayTitle }],
    },
    twitter: {
      card: "summary",
      title: displayTitle,
      description,
      images: ["/memento-artwork-512.png?v=2"],
    },
    robots: { index: false, follow: false },
  };
}

export default function ShareTokenLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
