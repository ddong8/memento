"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { AskComposerHandle } from "@/components/ask/AskComposer";
import { compressImageToDataUrl } from "@/lib/ask/turns";
import { showInAppToast } from "@/lib/native-notify";

/** An image attached to the next message: compressed to a data URL in the browser. */
export interface AttachedImage {
  id: string;
  name: string;
  dataUrl: string;
  size: number;
}

/**
 * Images attached to the composer: from the file picker, drag and drop, or a paste (in the input or anywhere on
 * the page while it is shown). One screenshot often reaches the clipboard in several formats and through both the
 * input's and the window's paste event; those copies are dropped so it is attached once.
 */
export function useAskAttachments(isShown: () => boolean) {
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  // The latest list for send handlers, updated before any event can read it
  const attachedImagesRef = useRef(attachedImages);
  useLayoutEffect(() => {
    attachedImagesRef.current = attachedImages;
  }, [attachedImages]);
  const [isDraggingOver, setIsDraggingOver] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastPasteTimeRef = useRef<number>(0);
  const recentPastedFingerprintsRef = useRef<Map<string, number>>(new Map());

  const addFilesAsImages = useCallback(async (files: FileList | File[] | null, isPaste = false) => {
    if (!files || files.length === 0) return;
    const now = Date.now();
    const newImgs: AttachedImage[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file.type.startsWith("image/")) continue;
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
    }
    if (newImgs.length > 0) {
      setAttachedImages((prev) => {
        const existingUrls = new Set(prev.map((img) => img.dataUrl));
        const toAdd = newImgs.filter((img) => !existingUrls.has(img.dataUrl));
        return [...prev, ...toAdd];
      });
    }
  }, []);

  const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    await addFilesAsImages(e.target.files, false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [addFilesAsImages]);

  const removeAttachedImage = useCallback((id: string) => {
    setAttachedImages((prev) => prev.filter((img) => img.id !== id));
  }, []);

  const handlePaste = useCallback(async (e: React.ClipboardEvent | ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    // 提取所有图片 items
    const rawImageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) rawImageFiles.push(file);
      }
    }
    if (rawImageFiles.length === 0) return;

    // 防抖：600ms 内忽略原生与合成事件的重复交叉触发
    const now = Date.now();
    if (now - lastPasteTimeRef.current < 600) {
      e.preventDefault();
      return;
    }
    lastPasteTimeRef.current = now;
    e.preventDefault();

    // 剪贴板常对单次截图同时生成多种格式（如 image/png 与 image/jpeg/bmp/tiff）或同尺寸多项
    // 若单次粘贴包含多个图片项，去重尺寸完全相同或默认同名项，优先保留首个无损 PNG 避免重复产生两张图片
    const filteredFiles: File[] = [];
    const seenSizes = new Set<number>();
    for (const f of rawImageFiles) {
      if (seenSizes.has(f.size)) continue;
      seenSizes.add(f.size);
      filteredFiles.push(f);
    }
    const imageFiles = filteredFiles.length > 1 && rawImageFiles.some(f => f.name === "image.png")
      ? [filteredFiles.find(f => f.type === "image/png") || filteredFiles[0]]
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
  }, []);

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
      let hasImage = false;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith("image/")) {
          hasImage = true;
          break;
        }
      }
      if (hasImage) {
        handlePaste(e);
      }
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [handlePaste, isShown]);

  return {
    attachedImages,
    setAttachedImages,
    attachedImagesRef,
    isDraggingOver,
    setIsDraggingOver,
    fileInputRef,
    addFilesAsImages,
    handleFileChange,
    removeAttachedImage,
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
