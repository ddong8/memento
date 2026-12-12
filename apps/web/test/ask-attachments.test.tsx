import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AskComposer } from "../src/components/ask/AskComposer";
import { AttachedImagesPreview } from "../src/components/ask/AskInputBanners";
import { cleanUserMessage, UserBubble } from "../src/components/ask/bubbles";
import { api, DEFAULT_MEDIA_UPLOAD_CONFIG } from "../src/lib/api-client";
import { formatAttachmentSize, inferAttachmentKind, type ChatAttachment } from "../src/lib/ask/turns";
import { detectMediaType } from "../src/components/viewers/media-utils";

describe("general chat attachments UI & helpers", () => {
  it("classifies audio, video, document, code/text, archive and image files accurately", () => {
    expect(inferAttachmentKind("会议录音.m4a", "")).toBe("audio");
    expect(inferAttachmentKind("voice.wav", "audio/wav")).toBe("audio");
    expect(inferAttachmentKind("clip.webm", "audio/webm")).toBe("audio");
    expect(inferAttachmentKind("demo.mp4", "video/mp4")).toBe("video");
    expect(inferAttachmentKind("需求说明.pdf", "application/pdf")).toBe("document");
    expect(inferAttachmentKind("计划.docx", "")).toBe("document");
    expect(inferAttachmentKind("数据.xlsx", "")).toBe("document");
    expect(inferAttachmentKind("汇报.pptx", "")).toBe("document");
    expect(inferAttachmentKind("server.ts", "")).toBe("text");
    expect(inferAttachmentKind("archive.zip", "application/zip")).toBe("archive");
    expect(inferAttachmentKind("shot.png", "image/png")).toBe("image");
    expect(formatAttachmentSize(1536)).toBe("1.5 KB");
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe("2.00 MB");
    expect(detectMediaType("voice.m4a")).toBe("audio");
    expect(detectMediaType("report.pdf")).toBe("pdf");
  });

  it("strips server-injected attachment path preamble from user bubble text", () => {
    const raw =
      "【用户上传了附件 #1（音频）】\n" +
      "文件名: 会议录音.m4a (2.40 MB, audio/mp4)\n" +
      "本地文件路径: /tmp/memento_attachments/conv1/att_1.m4a\n" +
      "提示: 这是音频文件，你可以用本机工具分析。\n\n" +
      "请帮我把这段录音整理成会议纪要";
    expect(cleanUserMessage(raw)).toBe("请帮我把这段录音整理成会议纪要");
  });

  it("renders composer attachment button with paperclip icon, count badge and uploading lock", () => {
    const html = renderToString(
      createElement(AskComposer, {
        onSendText: () => {},
        onStop: () => {},
        onPaste: () => {},
        onOpenFilePicker: () => {},
        onToggleVoice: () => {},
        onFocusMobileCollapse: () => {},
        onWarmupAsk: () => {},
        onDeviceSwitch: () => {},
        turnsRef: { current: [] },
        bottomRef: { current: null },
        devices: [],
        selectedDevice: "auto",
        configLocked: false,
        executionMode: "ai",
        streaming: false,
        isReconnecting: false,
        isRecordingVoice: false,
        attachedImageCount: 1,
        attachedFileCount: 2,
        isUploadingAttachments: true,
        placeholderText: "输入消息…",
        sendLabel: "发送",
        stopLabel: "停止",
        isZh: true,
      }),
    );
    expect(html).toContain("上传附件");
    expect(html).toContain(">3<");
    expect(html).toContain("上传中…");
  });

  it("renders mixed image thumbnails and audio/doc attachment pills with status & retry", () => {
    const html = renderToString(
      createElement(AttachedImagesPreview, {
        attachedImages: [{ id: "img1", name: "screen.png", dataUrl: "data:image/png;base64,AA==", size: 1024 }],
        attachedFiles: [
          { id: "f1", name: "会议录音.m4a", size: 2_500_000, mime: "audio/mp4", kind: "audio", status: "ready" },
          { id: "f2", name: "规格说明.pdf", size: 800_000, mime: "application/pdf", kind: "document", status: "error", error: "网络超时" },
        ],
        isZh: true,
        onRemove: () => {},
        onRemoveFile: () => {},
        onRetryFile: () => {},
      }),
    );
    expect(html).toContain("screen.png");
    expect(html).toContain("会议录音.m4a");
    expect(html).toContain("规格说明.pdf");
    expect(html).toContain("网络超时");
    expect(html).toContain("重试");
    expect(html).toContain("已附加 1 张图片、2 个文件");
  });

  it("renders inline audio player and document cards inside UserBubble with Chinese download link", () => {
    const attachments: ChatAttachment[] = [
      {
        id: "att1",
        name: "客户访谈.m4a",
        mime: "audio/mp4",
        size: 1_234_567,
        kind: "audio",
        url: "/api/media/file/files/u/u1/aa/att1.m4a?exp=123&sig=abc",
      },
      {
        id: "att2",
        name: "需求说明书.pdf",
        mime: "application/pdf",
        size: 512_000,
        kind: "document",
        url: "/api/media/file/files/u/u1/bb/att2.pdf?exp=123&sig=def",
      },
    ];
    const html = renderToString(
      createElement(UserBubble, {
        index: 0,
        content: "请总结录音和文档的重点",
        attachments,
      }),
    );
    expect(html).toContain("客户访谈.m4a");
    expect(html).toContain("<audio");
    expect(html).toContain("需求说明书.pdf");
    expect(html).toContain("download=1");
    expect(html).toContain(encodeURIComponent("客户访谈.m4a"));
    expect(html).toContain("请总结录音和文档的重点");
  });

  it("renders live upload progress percentage and progress bar for large uploading attachments", () => {
    const html = renderToString(
      createElement(AttachedImagesPreview, {
        attachedImages: [],
        attachedFiles: [
          {
            id: "f-big",
            name: "项目演示.mp4",
            size: 180 * 1024 * 1024,
            mime: "video/mp4",
            kind: "video",
            status: "uploading",
            progress: 64,
          },
        ],
        isZh: true,
        onRemove: () => {},
        onRemoveFile: () => {},
      }),
    );
    expect(html).toContain("项目演示.mp4");
    expect(html).toContain("上传中 64%");
    expect(html).toContain("width:64%");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("chunks attachments above direct upload threshold via init/part/complete and aborts cleanly on failure", async () => {
    expect(DEFAULT_MEDIA_UPLOAD_CONFIG.max_attachment_mb).toBe(500);
    expect(DEFAULT_MEDIA_UPLOAD_CONFIG.chunk_size_bytes).toBe(5 * 1024 * 1024);
    expect(DEFAULT_MEDIA_UPLOAD_CONFIG.direct_upload_threshold_bytes).toBe(5 * 1024 * 1024);

    const calls: Array<{ url: string; method: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      calls.push({ url, method });
      if (url.endsWith("/api/media/upload/init")) {
        return new Response(JSON.stringify({ upload_id: "sess1234567890abcdef", part_size: 4, total_parts: 3 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/media/upload/sess1234567890abcdef/part/")) {
        return new Response(JSON.stringify({ part_number: 1, size: 4, etag: "etag" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/media/upload/sess1234567890abcdef/complete")) {
        return new Response(
          JSON.stringify({
            attachment: {
              id: "attbig",
              name: "big.mp4",
              mime: "video/mp4",
              size: 10,
              kind: "video",
              url: "/api/media/file/files/u/u1/ab/attbig.mp4?exp=999&sig=ok",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const progressHistory: number[] = [];
    const fakeFile = new File([new Uint8Array(10)], "big.mp4", { type: "video/mp4" });
    const uploaded = await api.uploadAttachment(fakeFile, {
      config: {
        max_attachment_bytes: 500 * 1024 * 1024,
        max_attachment_mb: 500,
        max_attachments_per_message: 10,
        chunk_size_bytes: 4,
        direct_upload_threshold_bytes: 5,
      },
      onProgress: (p) => progressHistory.push(p),
    });
    expect(uploaded.id).toBe("attbig");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/media/upload/init"))).toBe(true);
    expect(calls.filter((c) => c.method === "PUT" && c.url.includes("/part/"))).toHaveLength(3);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/complete"))).toBe(true);
    expect(progressHistory[progressHistory.length - 1]).toBe(100);

    // Retry path: transient HTTP 499 on part 2 recovers cleanly without aborting session
    calls.length = 0;
    let part2Attempts = 0;
    fetchSpy.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      calls.push({ url, method });
      if (url.endsWith("/api/media/upload/init")) {
        return new Response(JSON.stringify({ upload_id: "sessretry499abcdef01", part_size: 4, total_parts: 2 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/part/1")) {
        return new Response(JSON.stringify({ part_number: 1, size: 4, etag: "e1" }), { status: 200 });
      }
      if (url.includes("/part/2")) {
        part2Attempts += 1;
        if (part2Attempts === 1) {
          return new Response("Client Closed Request", { status: 499 });
        }
        return new Response(JSON.stringify({ part_number: 2, size: 4, etag: "e2" }), { status: 200 });
      }
      if (url.endsWith("/complete")) {
        return new Response(
          JSON.stringify({
            attachment: {
              id: "attretry",
              name: "retry.wav",
              mime: "audio/wav",
              size: 8,
              kind: "audio",
              url: "/api/media/file/files/u/u1/ab/attretry.wav?exp=999&sig=ok",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const retried = await api.uploadAttachment(new File([new Uint8Array(8)], "retry.wav", { type: "audio/wav" }), {
      config: {
        max_attachment_bytes: 500 * 1024 * 1024,
        max_attachment_mb: 500,
        max_attachments_per_message: 10,
        chunk_size_bytes: 4,
        direct_upload_threshold_bytes: 5,
      },
    });
    expect(retried.id).toBe("attretry");
    expect(part2Attempts).toBe(2);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    // Abort path: when part 2 returns 400, client issues DELETE cleanup
    calls.length = 0;
    fetchSpy.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      calls.push({ url, method });
      if (url.endsWith("/api/media/upload/init")) {
        return new Response(JSON.stringify({ upload_id: "sessabort1234567890", part_size: 4, total_parts: 2 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/part/2")) {
        return new Response(JSON.stringify({ detail: "分片校验失败" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/part/1")) {
        return new Response(JSON.stringify({ part_number: 1, size: 4, etag: "e1" }), { status: 200 });
      }
      if (method === "DELETE") {
        return new Response(JSON.stringify({ aborted: true }), { status: 200 });
      }
      return new Response("err", { status: 500 });
    });

    await expect(
      api.uploadAttachment(new File([new Uint8Array(8)], "fail.mp4", { type: "video/mp4" }), {
        config: {
          max_attachment_bytes: 500 * 1024 * 1024,
          max_attachment_mb: 500,
          max_attachments_per_message: 10,
          chunk_size_bytes: 4,
          direct_upload_threshold_bytes: 5,
        },
      }),
    ).rejects.toThrow("分片校验失败");
    expect(calls.filter((c) => c.method === "PUT" && c.url.includes("/part/2"))).toHaveLength(1);
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/api/media/upload/sessabort1234567890"))).toBe(true);
  });
});
