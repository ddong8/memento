"use client";

import type { ChangeEventHandler, ClipboardEventHandler, ReactNode, RefObject } from "react";
import { AskComposer, type AskComposerHandle } from "@/components/ask/AskComposer";
import type { DeviceSummary } from "@/lib/api-client";
import type { ExecutionMode, Turn } from "@/lib/ask/turns";

export interface AskComposerDockProps {
  composerRef: RefObject<AskComposerHandle | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  initialValue: string;
  onCacheSync: (val: string) => void;
  onSendText: (text: string) => void;
  onStop: () => void;
  onFileChange: ChangeEventHandler<HTMLInputElement>;
  onPaste: ClipboardEventHandler<HTMLTextAreaElement>;
  onOpenFilePicker: () => void;
  onToggleVoice: () => void;
  onFocusMobileCollapse: () => void;
  onWarmupAsk: () => void;
  onDeviceSwitch: (dev: string) => void;
  turnsRef: RefObject<Turn[]>;
  bottomRef: RefObject<HTMLDivElement | null>;
  devices: DeviceSummary[];
  selectedDevice: string;
  configLocked: boolean;
  executionMode: ExecutionMode;
  streaming: boolean;
  isReconnecting: boolean;
  isRecordingVoice: boolean;
  attachedImageCount: number;
  attachedFileCount: number;
  isUploadingAttachments: boolean;
  placeholderText: string;
  compactPlaceholderText: string;
  sendLabel: string;
  stopLabel: string;
  isZh: boolean;
  toolbarLeftSlot?: ReactNode;
}

export function AskComposerDock({
  composerRef,
  fileInputRef,
  initialValue,
  onCacheSync,
  onSendText,
  onStop,
  onFileChange,
  onPaste,
  onOpenFilePicker,
  onToggleVoice,
  onFocusMobileCollapse,
  onWarmupAsk,
  onDeviceSwitch,
  turnsRef,
  bottomRef,
  devices,
  selectedDevice,
  configLocked,
  executionMode,
  streaming,
  isReconnecting,
  isRecordingVoice,
  attachedImageCount,
  attachedFileCount,
  isUploadingAttachments,
  placeholderText,
  compactPlaceholderText,
  sendLabel,
  stopLabel,
  isZh,
  toolbarLeftSlot,
}: AskComposerDockProps) {
  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={onFileChange}
      />

      <AskComposer
        ref={composerRef}
        initialValue={initialValue}
        onCacheSync={onCacheSync}
        onSendText={onSendText}
        onStop={onStop}
        onPaste={onPaste}
        onOpenFilePicker={onOpenFilePicker}
        onToggleVoice={onToggleVoice}
        onFocusMobileCollapse={onFocusMobileCollapse}
        onWarmupAsk={onWarmupAsk}
        onDeviceSwitch={onDeviceSwitch}
        turnsRef={turnsRef}
        bottomRef={bottomRef}
        devices={devices}
        selectedDevice={selectedDevice}
        configLocked={configLocked}
        executionMode={executionMode}
        streaming={streaming}
        isReconnecting={isReconnecting}
        isRecordingVoice={isRecordingVoice}
        attachedImageCount={attachedImageCount}
        attachedFileCount={attachedFileCount}
        isUploadingAttachments={isUploadingAttachments}
        placeholderText={placeholderText}
        compactPlaceholderText={compactPlaceholderText}
        sendLabel={sendLabel}
        stopLabel={stopLabel}
        isZh={isZh}
        toolbarLeftSlot={toolbarLeftSlot}
      />
    </>
  );
}
