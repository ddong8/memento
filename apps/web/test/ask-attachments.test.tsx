import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AskComposer } from "../src/components/ask/AskComposer";
import { AttachedImagesPreview } from "../src/components/ask/AskInputBanners";
import { cleanUserMessage, UserBubble } from "../src/components/ask/bubbles";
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
});
