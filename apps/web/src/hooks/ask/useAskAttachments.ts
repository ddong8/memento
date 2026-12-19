"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { AskComposerHandle } from "@/components/ask/AskComposer";
import { api, DEFAULT_MEDIA_UPLOAD_CONFIG, type MediaUploadConfig } from "@/lib/api-client";
import {
  compressImageToDataUrl,
  inferAttachmentKind,
  type ChatAttachment,
  type ChatAttachmentKind,
} from "@/lib/ask/turns";
import { showInAppToast } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export const MAX_ATTACHMENT_BYTES = DEFAULT_MEDIA_UPLOAD_CONFIG.max_attachment_bytes; // 500 MiB default
export const MAX_FILE_ATTACHMENTS = DEFAULT_MEDIA_UPLOAD_CONFIG.max_attachments_per_message;

/** An image attached to the next message: compressed to a data URL in the browser. */
export interface AttachedImage {
  id: string;
  name: string;
  dataUrl: string;
  size: number;
}

/** A non-image file attached to the next message: uploaded to object storage before sending. */
export interface AttachedFile {
  id: string;
  name: string;
  size: number;
  mime: string;
  kind: ChatAttachmentKind;
  status: "uploading" | "ready" | "error";
  progress?: number;
  error?: string;
  attachment?: ChatAttachment;
  file?: File;
}

function isRasterImageFile(file: File): boolean {
  const type = (file.type || "").toLowerCase();
  if (type.startsWith("image/") && type !== "image/svg+xml") return true;
  const ext = (file.name || "").split(".").pop()?.toLowerCase() || "";
  return ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"].includes(ext);
}

/**
 * Images and general file attachments for the composer: from the file picker, drag and drop, or a paste (in the
 * input or anywhere on the page while it is shown). One screenshot often reaches the clipboard in several formats
 * and through both the input's and the window's paste event; those copies are dropped so it is attached once.
 */
export function useAskAttachments(isShown: () => boolean) {
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([]);
  // The latest lists for send handlers, updated before any event can read them
  const attachedImagesRef = useRef(attachedImages);
  useLayoutEffect(() => {
    attachedImagesRef.current = attachedImages;
  }, [attachedImages]);
  const attachedFilesRef = useRef(attachedFiles);
  useLayoutEffect(() => {
    attachedFilesRef.current = attachedFiles;
  }, [attachedFiles]);

  const [isDraggingOver, setIsDraggingOver] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastPasteTimeRef = useRef<number>(0);
  const recentPastedFingerprintsRef = useRef<Map<string, number>>(new Map());
  const uploadAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const mediaConfigRef = useRef<MediaUploadConfig>(DEFAULT_MEDIA_UPLOAD_CONFIG);
  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    const aborts = uploadAbortsRef.current;
    void api
      .getMediaConfig()
      .then((cfg) => {
        if (mountedRef.current && cfg) {
          mediaConfigRef.current = cfg;
        }
      })
      .catch((err) => { logWebDiagIfUnexpected("useAskAttachments:useAskAttachments", err); });
    return () => {
      mountedRef.current = false;
      for (const ctrl of aborts.values()) ctrl.abort();
      aborts.clear();
    };
  }, []);

  const uploadSingleFile = useCallback(async (id: string, file: File) => {
    const controller = new AbortController();
    uploadAbortsRef.current.get(id)?.abort();
    uploadAbortsRef.current.set(id, controller);
    try {
      const uploaded = await api.uploadAttachment(file, {
        config: mediaConfigRef.current,
        signal: controller.signal,
        onProgress: (pct) => {
          if (!mountedRef.current || controller.signal.aborted) return;
          setAttachedFiles((prev) =>
            prev.map((item) => (item.id === id && item.status === "uploading" ? { ...item, progress: pct } : item)),
          );
        },
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      setAttachedFiles((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                name: uploaded.name || item.name,
                mime: uploaded.mime || item.mime,
                size: uploaded.size || item.size,
                kind: uploaded.kind || item.kind,
                status: "ready",
                progress: 100,
                error: undefined,
                attachment: uploaded,
                file: undefined,
              }
            : item,
        ),
      );
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted || (err as { name?: string })?.name === "AbortError") {
        return;
      }
      const msg = err instanceof Error ? err.message : "上传失败";
      setAttachedFiles((prev) =>
        prev.map((item) => (item.id === id ? { ...item, status: "error", progress: undefined, error: msg, file } : item)),
      );
      showInAppToast("附件上传失败", `${file.name || "文件"}: ${msg}`);
    } finally {
      if (uploadAbortsRef.current.get(id) === controller) {
        uploadAbortsRef.current.delete(id);
      }
    }
  }, []);

  const addFiles = useCallback(
    async (files: FileList | File[] | null, isPaste = false) => {
      if (!files || files.length === 0) return;
      const now = Date.now();
      const newImgs: AttachedImage[] = [];
      const toUpload: Array<{ id: string; file: File; entry: AttachedFile }> = [];
      const existingFileCount = attachedFilesRef.current.length;

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (!file) continue;

        if (isRasterImageFile(file)) {
          if (isPaste) {
            const fp = `${file.name || "image.png"}_${file.size}_${file.lastModified || 0}`;
            const lastSeen = recentPastedFingerprintsRef.current.get(fp) || 0;
            if (now - lastSeen < 1500) continue;
            recentPastedFingerprintsRef.current.set(fp, now);
          }
          try {
            const dataUrl = await compressImageToDataUrl(file);
            newImgs.push({ id: crypto.randomUUID(), name: file.name || "image.png", dataUrl, size: file.size });
          } catch (err) {
            console.error("Failed to compress image:", err);
          }
          continue;
        }

        // General non-image attachment (audio, video, PDF, Office docs, text/code, archives, etc.)
        const cfg = mediaConfigRef.current;
        if (file.size <= 0) {
          showInAppToast("无法附加空文件", file.name || "未命名文件");
          continue;
        }
        if (file.size > cfg.max_attachment_bytes) {
          showInAppToast("附件超过大小限制", `${file.name || "文件"} 超过 ${cfg.max_attachment_mb} MB 上限`);
          continue;
        }
        if (existingFileCount + toUpload.length >= cfg.max_attachments_per_message) {
          showInAppToast("附件数量已达上限", `单次提问最多附加 ${cfg.max_attachments_per_message} 个文件`);
          break;
        }
        const fp = `${file.name || "file"}_${file.size}_${file.lastModified || 0}`;
        if (isPaste) {
          const lastSeen = recentPastedFingerprintsRef.current.get(fp) || 0;
          if (now - lastSeen < 1500) continue;
          recentPastedFingerprintsRef.current.set(fp, now);
        }
        const duplicate = attachedFilesRef.current.some(
          (f) => f.name === (file.name || "attachment") && f.size === file.size && f.status !== "error",
        );
        if (duplicate) continue;

        const id = crypto.randomUUID();
        const kind = inferAttachmentKind(file.name || "", file.type || "");
        toUpload.push({
          id,
          file,
          entry: {
            id,
            name: file.name || "attachment",
            size: file.size,
            mime: file.type || "application/octet-stream",
            kind,
            status: "uploading",
            file,
          },
        });
      }

      if (newImgs.length > 0) {
        setAttachedImages((prev) => {
          const existingUrls = new Set(prev.map((img) => img.dataUrl));
          const toAdd = newImgs.filter((img) => !existingUrls.has(img.dataUrl));
          return [...prev, ...toAdd];
        });
      }

      if (toUpload.length > 0) {
        setAttachedFiles((prev) => [...prev, ...toUpload.map((x) => x.entry)]);
        const threshold = mediaConfigRef.current.direct_upload_threshold_bytes;
        const smallJobs = toUpload.filter((job) => job.file.size <= threshold);
        const largeJobs = toUpload.filter((job) => job.file.size > threshold);
        const tasks: Array<Promise<void>> = [];
        // Upload small files with low concurrency (up to 2)
        if (smallJobs.length > 0) {
          let cursor = 0;
          const smallWorkers = Array.from({ length: Math.min(2, smallJobs.length) }, async () => {
            while (cursor < smallJobs.length) {
              const job = smallJobs[cursor++]!;
              await uploadSingleFile(job.id, job.file);
            }
          });
          tasks.push(Promise.all(smallWorkers).then(() => {}));
        }
        // Serialize large chunked files (1 file at a time) so batch uploads never starve slow WAN/frp tunnels
        if (largeJobs.length > 0) {
          tasks.push(
            (async () => {
              for (const job of largeJobs) {
                await uploadSingleFile(job.id, job.file);
              }
            })(),
          );
        }
        await Promise.all(tasks);
      }
    },
    [uploadSingleFile],
  );

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      await addFiles(e.target.files, false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    },
    [addFiles],
  );

  const removeAttachedImage = useCallback((id: string) => {
    setAttachedImages((prev) => prev.filter((img) => img.id !== id));
  }, []);

  const removeAttachedFile = useCallback((id: string) => {
    uploadAbortsRef.current.get(id)?.abort();
    uploadAbortsRef.current.delete(id);
    setAttachedFiles((prev) => prev.filter((f) => f.id !== id));
  }, []);

  const retryAttachedFile = useCallback(
    (id: string) => {
      const target = attachedFilesRef.current.find((f) => f.id === id);
      if (!target?.file) return;
      setAttachedFiles((prev) =>
        prev.map((item) => (item.id === id ? { ...item, status: "uploading", progress: 0, error: undefined } : item)),
      );
      void uploadSingleFile(id, target.file);
    },
    [uploadSingleFile],
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent | ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      // 提取剪贴板中的所有图片与其他文件 items
      const rawImageFiles: File[] = [];
      const otherFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (!file) continue;
        if (item.type.startsWith("image/") && item.type !== "image/svg+xml") {
          rawImageFiles.push(file);
        } else {
          otherFiles.push(file);
        }
      }
      if (rawImageFiles.length === 0 && otherFiles.length === 0) return;

      // 防抖：600ms 内忽略原生与合成事件的重复交叉触发
      const now = Date.now();
      if (now - lastPasteTimeRef.current < 600) {
        e.preventDefault();
        return;
      }
      lastPasteTimeRef.current = now;
      e.preventDefault();

      if (rawImageFiles.length > 0) {
        // 剪贴板常对单次截图同时生成多种格式（如 image/png 与 image/jpeg/bmp/tiff）或同尺寸多项
        // 若单次粘贴包含多个图片项，去重尺寸完全相同或默认同名项，优先保留首个无损 PNG 避免重复产生两张图片
        const filteredFiles: File[] = [];
        const seenSizes = new Set<number>();
        for (const f of rawImageFiles) {
          if (seenSizes.has(f.size)) continue;
          seenSizes.add(f.size);
          filteredFiles.push(f);
        }
        const imageFiles =
          filteredFiles.length > 1 && rawImageFiles.some((f) => f.name === "image.png")
            ? [filteredFiles.find((f) => f.type === "image/png") || filteredFiles[0]]
            : filteredFiles;

        const newImgs: AttachedImage[] = [];
        const seenDataUrls = new Set<string>();
        for (const file of imageFiles) {
          const fp = `${file.name || "image.png"}_${file.size}_${file.lastModified || 0}`;
          const lastSeen = recentPastedFingerprintsRef.current.get(fp) || 0;
          if (now - lastSeen < 1500) continue;
          recentPastedFingerprintsRef.current.set(fp, now);
          try {
            const dataUrl = await compressImageToDataUrl(file);
            if (seenDataUrls.has(dataUrl)) continue;
            seenDataUrls.add(dataUrl);
            newImgs.push({
              id: crypto.randomUUID(),
              name: file.name || "pasted_image.png",
              dataUrl,
              size: file.size,
            });
          } catch (err) {
            console.error("Failed to process pasted image:", err);
          }
        }

        if (newImgs.length > 0) {
          setAttachedImages((prev) => {
            const existingUrls = new Set(prev.map((img) => img.dataUrl));
            const toAdd = newImgs.filter((img) => !existingUrls.has(img.dataUrl));
            return [...prev, ...toAdd];
          });
        }
      }

      if (otherFiles.length > 0) {
        await addFiles(otherFiles, true);
      }
    },
    [addFiles],
  );

  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      // 若焦点在输入框/文本域内，已有 GhostInput 自身的 onPaste 处理，避免冒泡至 window 二次触发
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.defaultPrevented || !isShown()) return;

      const items = e.clipboardData?.items;
      if (!items) return;
      let hasFile = false;
      for (let i = 0; i < items.length; i++) {
        if (items[i].kind === "file") {
          hasFile = true;
          break;
        }
      }
      if (hasFile) {
        void handlePaste(e);
      }
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [handlePaste, isShown]);

  const isUploadingAttachments = attachedFiles.some((f) => f.status === "uploading");

  return {
    attachedImages,
    setAttachedImages,
    attachedImagesRef,
    attachedFiles,
    setAttachedFiles,
    attachedFilesRef,
    isUploadingAttachments,
    isDraggingOver,
    setIsDraggingOver,
    fileInputRef,
    addFiles,
    addFilesAsImages: addFiles,
    handleFileChange,
    removeAttachedImage,
    removeAttachedFile,
    retryAttachedFile,
    handlePaste,
  };
}

/**
 * A desktop window captured by the Electron global shortcut / tray ("memento:attach-snapshot"): attached as an
 * image (at most 6), tagged at the top of the composer's text, and announced with a toast.
 */
export function useDesktopSnapshots({
  setAttachedImages,
  composerRef,
  isZh,
}: {
  setAttachedImages: React.Dispatch<React.SetStateAction<AttachedImage[]>>;
  composerRef: React.RefObject<AskComposerHandle | null>;
  isZh: boolean;
}) {
  useEffect(() => {
    const onSnap = (ev: Event) => {
      const detail = (ev as CustomEvent<{ title?: string; dataUrl?: string }>).detail;
      if (!detail?.dataUrl) return;
      const title = detail.title || (isZh ? "桌面窗口截图" : "Desktop Snapshot");
      setAttachedImages((prev) => {
        if (prev.length >= 6) return prev;
        return [
          ...prev,
          {
            id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: `${title.slice(0, 32)}.png`,
            dataUrl: detail.dataUrl!,
            size: Math.round((detail.dataUrl!.length * 3) / 4),
          },
        ];
      });
      const existing = composerRef.current?.getValue?.() || "";
      const tag = isZh ? `[桌面窗口截图: ${title}] ` : `[Desktop Snapshot: ${title}] `;
      if (!existing.includes(tag)) {
        composerRef.current?.setValue(existing ? `${tag}\n${existing}` : tag);
      }
      composerRef.current?.focus();
      showInAppToast(isZh ? "已抓取桌面窗口到对话" : "Desktop snapshot attached", title);
    };
    window.addEventListener("memento:attach-snapshot", onSnap);
    return () => window.removeEventListener("memento:attach-snapshot", onSnap);
  }, [isZh, setAttachedImages, composerRef]);
}
