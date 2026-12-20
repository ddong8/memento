"use client";

import dynamic from "next/dynamic";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api, type DocumentDetail } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { locatePassage } from "@/lib/passage-anchor";
import { recordTiming } from "@/lib/workspace-timing";
import { detectMediaType } from "@/components/viewers/media-utils";
import { CategoryIcon, ToolGlyph } from "@/components/aurora/Icon";
import { Chip, Glass } from "@/components/aurora/primitives";
import BacklinksPanel from "@/components/BacklinksPanel";

const MarkdownViewer = dynamic(() => import("@/components/viewers/MarkdownViewer"), {
  ssr: false,
  loading: () => <div className="p-4 text-xs text-[var(--aurora-fg3)]">...</div>,
});

const AudioPlayer = dynamic(
  () => import("@/components/viewers/MediaPreview").then((m) => m.AudioPlayer),
  { ssr: false },
);

const VideoPlayer = dynamic(
  () => import("@/components/viewers/MediaPreview").then((m) => m.VideoPlayer),
  { ssr: false },
);

const ConfigViewer = dynamic(() => import("@/components/viewers/ConfigViewer"), {
  ssr: false,
  loading: () => <div className="p-4 text-xs text-[var(--aurora-fg3)]">...</div>,
});

export function DocumentViewClient({ docId: docIdProp }: { docId?: string }) {
  const params = useParams();
  const docId = docIdProp ?? (params?.id as string);
  return <DocumentViewInner key={docId} docId={docId} />;
}

function DocumentViewInner({ docId }: { docId: string }) {
  const [failed, setFailed] = useState<"missing" | "network" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [located, setLocated] = useState<boolean | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const [doc, setDoc] = useState<DocumentDetail | null>(null);
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const dt = t.document;

  useEffect(() => {
    const ctrl = new AbortController();
    const start = performance.now();
    api
      .getDocument(docId, ctrl.signal)
      .then((result) => {
        if (ctrl.signal.aborted) return;
        recordTiming("document.load", start);
        setDoc(result);
      })
      .catch((error) => {
        if (!ctrl.signal.aborted) {
          setFailed(/API (403|404|410)\b/.test(String(error)) ? "missing" : "network");
        }
      });
    return () => ctrl.abort();
  }, [docId, attempt]);

  useEffect(() => {
    if (!doc || window.location.hash !== "#passage") return;
    let range: Range | undefined;
    const frame = requestAnimationFrame(() => {
      range = body.current ? locatePassage(body.current, docId, doc.synced_at) : undefined;
      setLocated(!!range);
      if (!range) return;
      if (typeof Highlight !== "undefined" && CSS.highlights) {
        CSS.highlights.set("memory-passage", new Highlight(range));
      } else {
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      const box = range.getBoundingClientRect();
      const scroller = body.current?.closest("main");
      if (scroller && scroller.scrollHeight > scroller.clientHeight) {
        scroller.scrollTop += box.top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3;
      } else {
        range.startContainer.parentElement?.scrollIntoView({ block: "center" });
        const offset = range.getBoundingClientRect().top;
        if (offset < 0 || offset > window.innerHeight * 0.8) {
          window.scrollBy(0, offset - window.innerHeight / 3);
        }
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      if (range && typeof CSS !== "undefined") CSS.highlights?.delete("memory-passage");
    };
  }, [doc, docId]);

  const back = (
    <button
      type="button"
      className="rounded-xl px-3 py-2 text-sm text-[var(--aurora-accent)] cursor-pointer"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.replace("/memory");
      }}
    >
      {dt?.back ?? (zh ? "返回" : "Back")}
    </button>
  );

  if (failed) {
    return (
      <div
        role="alert"
        className="mx-auto mt-20 max-w-md rounded-2xl border border-[var(--aurora-border)] p-6 text-center"
      >
        <h2 className="font-semibold">
          {failed === "missing"
            ? (dt?.unavailableTitle ?? (zh ? "原文已不可用" : "Document unavailable"))
            : (dt?.loadFailedTitle ?? (zh ? "暂时无法加载原文" : "Unable to load document"))}
        </h2>
        <p className="my-3 text-sm text-[var(--aurora-fg3)]">
          {failed === "missing"
            ? (dt?.unavailableDesc ?? (zh ? "请返回检索结果查看其他来源。" : "Try another source."))
            : (dt?.loadFailedDesc ?? (zh ? "请检查网络连接后重试。" : "Check your connection and try again."))}
        </p>
        {back}
        {failed === "network" && (
          <button
            type="button"
            className="rounded-xl bg-[var(--aurora-primary-grad)] px-4 py-2 text-sm text-white cursor-pointer"
            onClick={() => {
              setFailed(null);
              setAttempt((n) => n + 1);
            }}
          >
            {dt?.retry ?? (zh ? "重新加载" : "Retry")}
          </button>
        )}
      </div>
    );
  }

  if (!doc) {
    return <div style={{ color: "var(--aurora-fg4)", marginTop: 80, textAlign: "center" }}>{t.loading}</div>;
  }

  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  return (
    <>
      <div style={{ marginBottom: 18 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 6 }}>
          <ToolGlyph id={doc.tool_id} size={32} />
          <h2
            style={{
              margin: 0,
              fontSize: "clamp(20px, 3vw, 26px)",
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.02em",
            }}
          >
            {doc.title || doc.relative_path}
          </h2>
        </div>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 8,
            fontSize: 12,
            color: "var(--aurora-fg3)",
          }}
        >
          <Chip>{doc.tool_id}</Chip>
          <Chip tone="accent">
            <CategoryIcon category={doc.category} size={11} /> {doc.category}
          </Chip>
          <span>{(doc.file_size_bytes / 1024).toFixed(1)} KB</span>
          <span>
            {t.synced}: {new Date(doc.synced_at).toLocaleString(dateFmt)}
          </span>
        </div>
      </div>

      {doc.ai_summary && (
        <Glass
          padding={18}
          radius={18}
          style={{
            marginBottom: 18,
            border: "1px solid var(--aurora-accent-soft)",
            background: "var(--aurora-accent-soft)",
          }}
        >
          <Chip tone="accent" icon="sparkles" style={{ marginBottom: 8 }}>
            {dt?.aiSummary ?? "AI Summary"}
          </Chip>
          <div className="prose max-w-none">
            <MarkdownViewer content={doc.ai_summary} />
          </div>
        </Glass>
      )}

      {located !== null && (
        <div role="status" className="mb-3 flex items-center gap-2 text-xs text-[var(--aurora-fg3)]">
          {back}
          {located
            ? (dt?.passageLocated ?? (zh ? "已定位到命中段落" : "Matching passage highlighted"))
            : (dt?.passageNotLocated ?? (zh ? "无法唯一定位该段落，请在原文中查找。" : "No unique match. Search within this document."))}
        </div>
      )}

      <div ref={body} className="min-w-0 [overflow-wrap:anywhere]">
        <Glass padding={22} radius={20}>
          {(() => {
            const mediaType = detectMediaType(doc.relative_path || doc.title || "");
            const mediaUrl: string =
              typeof doc.content === "string" &&
              (doc.content.startsWith("http") ||
                doc.content.startsWith("/") ||
                doc.content.startsWith("file://"))
                ? doc.content
                : typeof doc.metadata?.s3_url === "string"
                  ? doc.metadata.s3_url
                  : typeof doc.metadata?.url === "string"
                    ? doc.metadata.url
                    : typeof doc.relative_path === "string" &&
                        (doc.relative_path.startsWith("/") || doc.relative_path.startsWith("file://"))
                      ? doc.relative_path
                      : "";

            if (mediaType === "video" && mediaUrl) {
              return (
                <div className="py-2">
                  <VideoPlayer src={mediaUrl} title={doc.title || doc.relative_path} />
                </div>
              );
            }
            if (mediaType === "audio" && mediaUrl) {
              return (
                <div className="py-2">
                  <AudioPlayer src={mediaUrl} title={doc.title || doc.relative_path} />
                </div>
              );
            }

            if (doc.content) {
              return doc.content_type === "markdown" ? (
                <MarkdownViewer content={doc.content} />
              ) : (
                <ConfigViewer content={doc.content} language={doc.content_type} />
              );
            }

            return (
              <div style={{ color: "var(--aurora-fg4)", textAlign: "center", padding: 32 }}>
                {dt?.contentInS3 ?? ""}
              </div>
            );
          })()}
        </Glass>
      </div>

      <BacklinksPanel docId={docId} />

      {doc.metadata && Object.keys(doc.metadata).length > 0 && (
        <div style={{ marginTop: 18 }}>
          <h3
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: "var(--aurora-fg3)",
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              marginBottom: 8,
            }}
          >
            {dt?.metadata ?? "Metadata"}
          </h3>
          <Glass padding={16} radius={18}>
            <ConfigViewer content={JSON.stringify(doc.metadata, null, 2)} />
          </Glass>
        </div>
      )}
    </>
  );
}
