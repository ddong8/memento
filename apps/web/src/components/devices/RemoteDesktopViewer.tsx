"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type CompositionEvent as ReactCompositionEvent,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import Link from "next/link";
import {
  REMOTE_DESKTOP_MAX_FILE_BYTES,
  normalizeRemoteDesktopCodecPreference,
  type RemoteDesktopClipboardImageMime,
  type RemoteDesktopCodecPreference,
  type RemoteDesktopCursorShape,
  type RemoteDesktopDeviceStatus,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopEncodedVideoFrame,
  type RemoteDesktopFsEntry,
  type RemoteDesktopFsRoot,
  type RemoteDesktopInputMessage,
  type RemoteDesktopModifiers,
  type RemoteDesktopMouseButton,
  type RemoteDesktopNativeVideoCodec,
  type RemoteDesktopPermissions,
  type RemoteDesktopQuality,
} from "@memento/core";
import { useI18n } from "@/lib/i18n";
import { useDevice } from "@/lib/device-context";
import { setMobileOrientation, useMobileOverlay } from "@/lib/mobile-overlay";
import { triggerHaptic } from "@/lib/haptics";
import type { VendorDocument, VendorElement } from "@/lib/vendor-dom";
import { Icon, PlatformGlyph, type IconName } from "@/components/aurora/Icon";
import { Btn, Glass } from "@/components/aurora/primitives";
import { getRemoteDesktopDeviceStatus } from "@/lib/api/remote-desktop";
import {
  buildRemoteDesktopHref,
  formatRemoteBackLabel,
  resolveSafeRemoteBackHref,
} from "@/lib/remote-desktop/navigation";
import {
  readRecentRemoteDeviceIds,
  readStoredAudioEnabled,
  readStoredDisplayForDevice,
  readStoredFitMode,
  readStoredRemoteQuality,
  readStoredTouchScrollLock,
  recordRecentRemoteDevice,
  writeStoredAudioEnabled,
  writeStoredDisplayForDevice,
  writeStoredFitMode,
  writeStoredRemoteQuality,
  writeStoredTouchScrollLock,
} from "@/lib/remote-desktop/preferences";
import {
  RemoteDesktopClient,
  applyTrackpadAcceleration,
  base64ToUint8Array,
  computeAutoFollowPan,
  computeRenderedVideoSubRect,
  mapPointerToVideoNormalizedRotated,
  mapVideoNormalizedToElementPercent,
  remapCrossOsKeyModifiers,
  rotateTrackpadDelta,
  type RemoteDesktopClientOptions,
  type RemoteDesktopConnectionState,
  type RemoteDesktopDownloadHandle,
  type RemoteDesktopDownloadProgress,
  type RemoteDesktopFileProgress,
  type RemoteDesktopFileTransferHandle,
  type RemoteDesktopFsListResult,
  type RemoteDesktopSendFileOptions,
  type RemoteDesktopTelemetry,
} from "@/lib/remote-desktop/client";
import { WebCodecsVideoPipeline } from "@/lib/remote-desktop/webcodecs-player";
import {
  WebCodecsWorkerPipeline,
  canUseWebCodecsWorker,
} from "@/lib/remote-desktop/webcodecs-worker-pipeline";
import { sendRemoteScreenshotToAskAi } from "@/lib/remote-desktop/ask-bridge";

type NativeVideoPipelineLike = Pick<
  WebCodecsVideoPipeline,
  | "feedFrame"
  | "isDisposed"
  | "isConfigured"
  | "setSharpness"
  | "setZoomScale"
  | "setViewportSize"
  | "refreshViewportSize"
  | "captureSnapshotBlob"
  | "getMetrics"
  | "dispose"
>;

export interface RemoteDesktopClientLike {
  connect: () => Promise<void>;
  disconnect: (opts?: { notifyServer?: boolean }) => Promise<void>;
  sendInput: (msg: RemoteDesktopInputMessage) => boolean;
  switchDisplay: (displayId: string) => boolean;
  setQuality: (quality: RemoteDesktopQuality) => boolean;
  setBackgroundThrottle?: (throttled: boolean) => boolean;
  setCustomFps?: (fps: number | null) => boolean;
  setCodecPreference?: (pref: RemoteDesktopCodecPreference) => Promise<boolean> | boolean;
  setAudio: (enabled: boolean) => boolean;
  setViewOnly: (viewOnly: boolean) => void;
  syncClipboardToHost: (text?: string) => Promise<boolean>;
  syncClipboardImageToHost?: (blob: Blob) => Promise<boolean>;
  pullClipboardFromHost: () => boolean;
  wakeDisplay: () => boolean;
  sendShortcut: (keys: string[]) => boolean;
  sendText: (text: string) => boolean;
  releaseAllKeys: () => boolean;
  lockScreen?: () => boolean;
  setAutoLock?: (enabled: boolean) => boolean;
  setPrivacyScreen?: (enabled: boolean) => boolean;
  setClipboardSync?: (enabled: boolean) => boolean;
  requestKeyframe?: () => boolean;
  sendFile?: (
    file: File,
    onProgressOrOpts?:
      | ((progress: RemoteDesktopFileProgress) => void)
      | RemoteDesktopSendFileOptions,
  ) => RemoteDesktopFileTransferHandle;
  listRemoteDirectory?: (path?: string) => Promise<RemoteDesktopFsListResult>;
  downloadRemoteFile?: (
    remotePath: string,
    onProgress?: (progress: RemoteDesktopDownloadProgress) => void,
  ) => RemoteDesktopDownloadHandle;
  sendNativeVideoAck?: (ack: {
    frameId: number;
    renderFps: number;
    decodeMs: number;
    queueSize: number;
    droppedFrames?: number;
    coalescedFrames?: number;
    rafHz?: number;
    maxBurst?: number;
    rxGapMs?: number;
    rafGapMs?: number;
  }) => void;
  requestNativeVideoFallback?: (reason: string) => void;
  reportNativeRenderStats?: (stats: { fps: number; width: number; height: number }) => void;
}

export interface RemoteDesktopSwitchableDevice {
  id: string;
  device_id?: string;
  name: string;
  online?: boolean;
}

export interface RemoteDesktopViewerProps {
  deviceId: string;
  initialDeviceName?: string;
  initialViewOnly?: boolean;
  autoConnect?: boolean;
  initialTouchMode?: boolean;
  backHref?: string;
  backgroundMode?: boolean;
  portalManaged?: boolean;
  onMinimizeToBackground?: (targetHref?: string) => void;
  onRestoreFromBackground?: () => void;
  onSwitchDevice?: (nextDeviceId: string, nextDeviceName?: string) => void;
  onExitSession?: () => void;
  availableDevices?: RemoteDesktopSwitchableDevice[];
  clientFactory?: (options: RemoteDesktopClientOptions) => RemoteDesktopClientLike;
}

type NavigatorWithKeyboardLock = Navigator & {
  keyboard?: {
    lock?: (keyCodes?: string[]) => Promise<void>;
    unlock?: () => void;
  };
};

interface ViewerCopy {
  backToDevices: string;
  remoteDesktop: string;
  checkingDevice: string;
  checkingSubtitle: string;
  retryCheck: string;
  startConnect: string;
  reconnect: string;
  disconnect: string;
  connecting: string;
  reconnecting: string;
  connected: string;
  disconnected: string;
  connectionFailed: string;
  offlineTitle: string;
  offlineDesc: string;
  unsupportedTitle: string;
  unsupportedDesc: string;
  macScreenTitle: string;
  macScreenDesc: string;
  macScreenSteps: string[];
  macAccessTitle: string;
  macAccessDesc: string;
  macAccessSteps: string[];
  continueViewOnly: string;
  tryConnectAnyway: string;
  openRemoteTerminal: string;
  recheckPermissions: string;
  statusLoadError: string;
  p2pDirect: string;
  turnRelay: string;
  routePending: string;
  gpuHwBadge: string;
  webrtcBadge: string;
  limitCpu: string;
  limitBandwidth: string;
  perfHudToggleAria: string;
  perfHudTitle: string;
  perfHudCloseAria: string;
  perfHudPipeline: string;
  perfHudResolutionFps: string;
  perfHudBitrate: string;
  perfHudRouteRtt: string;
  perfHudEncodeLatency: string;
  perfHudDecodeLatency: string;
  perfHudStatus: string;
  perfHudStatusHealthy: string;
  displayLabel: string;
  primaryBadge: string;
  qualityAuto: string;
  qualitySmooth: string;
  qualityHd: string;
  qualityUltra: string;
  qualityMenuAria: string;
  codecModeTitle: string;
  codecSharpLabel: string;
  codecCompatLabel: string;
  codecSwitchedSharp: string;
  codecSwitchedCompat: string;
  sharpnessTitle: string;
  sharpnessOff: string;
  sharpnessStandard: string;
  sharpnessCrisp: string;
  minimizeToBg: string;
  minimizeToBgAria: string;
  pipRunningLabel: string;
  pipRestoreLabel: string;
  pipExpandPreview: string;
  pipCollapsePill: string;
  pipCloseDisconnect: string;
  pipEnlarge: string;
  pipShrink: string;
  askAiScreen: string;
  askAiScreenAria: string;
  askAiPromptTemplate: string;
  askAiSentToast: string;
  saveScreenshot: string;
  screenshotSavedToast: string;
  screenshotFailedToast: string;
  switchDeviceTitle: string;
  currentDeviceBadge: string;
  offlineDeviceBadge: string;
  modeControl: string;
  modeViewOnly: string;
  fitContain: string;
  fitActual: string;
  audioOn: string;
  audioOff: string;
  clipboard: string;
  autoClipboardSync: string;
  autoClipboardEnabled: string;
  autoClipboardDisabled: string;
  pushClipboard: string;
  pullClipboard: string;
  clipboardPushed: string;
  clipboardImagePushed: string;
  clipboardPushFailed: string;
  clipboardPulled: string;
  clipboardImagePulled: string;
  clipboardPulledEmpty: string;
  copyPulled: string;
  copyPulledImage: string;
  clipboardImageCopyFailed: string;
  clipboardImagePreviewAlt: string;
  shortcuts: string;
  swapCmdCtrl: string;
  swapCmdCtrlEnabled: string;
  swapCmdCtrlDisabled: string;
  wakeDisplay: string;
  wakeSent: string;
  refreshScreen: string;
  refreshSent: string;
  lockScreen: string;
  lockScreenSent: string;
  autoLockOnDisconnect: string;
  autoLockEnabled: string;
  autoLockDisabled: string;
  privacyScreen: string;
  privacyScreenEnabled: string;
  privacyScreenDisabled: string;
  privacyScreenUnsupported: string;
  privacyScreenActiveBadge: string;
  showLocalCursor: string;
  showLocalCursorEnabled: string;
  showLocalCursorDisabled: string;
  sendFile: string;
  remoteFiles: string;
  fsParentDir: string;
  fsRefresh: string;
  fsUploadHere: string;
  fsSearchPlaceholder: string;
  fsDownload: string;
  fsLoading: string;
  fsEmpty: string;
  fsNoMatches: string;
  fsUnsupported: string;
  fsDownloadDone: string;
  fsDownloadFailed: string;
  fsRootHome: string;
  fsRootDesktop: string;
  fsRootDownloads: string;
  fsRootDocuments: string;
  close: string;
  dropFileTitle: string;
  dropFileHint: string;
  fileTooLarge: string;
  fileSent: string;
  fileSendFailed: string;
  cancelTransfer: string;
  landscape: string;
  portrait: string;
  rotateScreen: string;
  moreActions: string;
  quickControlsSection: string;
  securitySection: string;
  inputAndCursorSection: string;
  fullscreenEnter: string;
  fullscreenExit: string;
  touchBarToggle: string;
  expandToolbar: string;
  collapseToolbar: string;
  dragToolbarHint: string;
  qualityAutoDesc: string;
  qualitySmoothDesc: string;
  qualityHdDesc: string;
  qualityUltraDesc: string;
  onlineSwitchHint: string;
  collapseTouchBar: string;
  expandTouchBar: string;
  touchKeyboard: string;
  touchTrackpad: string;
  touchDirect: string;
  touchScrollLock: string;
  touchScrollLockAria: string;
  switchDisplayShort: string;
  switchAppShort: string;
  switchedDisplayToast: string;
  zoomQuickToggle: string;
  leftClick: string;
  rightClick: string;
  scrollUp: string;
  scrollDown: string;
  keyCopy: string;
  keyPaste: string;
  keyEnter: string;
  keyBackspace: string;
  arrowUp: string;
  arrowDown: string;
  arrowLeft: string;
  arrowRight: string;
  imeLiveHint: string;
  imeLiveBadge: string;
  imeSentEchoPrefix: string;
  imeCloseAria: string;
  resetZoom: string;
  draggingBadge: string;
  viewOnlyBanner: string;
  comboHint: string;
  endedByHost: string;
}

const ZH_COPY: ViewerCopy = {
  backToDevices: "返回设备页",
  remoteDesktop: "远程桌面",
  checkingDevice: "正在检测设备远程桌面状态",
  checkingSubtitle: "正在核对设备在线状态、显示器列表与系统授权...",
  retryCheck: "重新检测",
  startConnect: "开始远程连接",
  reconnect: "重新连接",
  disconnect: "断开",
  connecting: "正在建立加密画面通道...",
  reconnecting: "连接波动，正在尝试恢复...",
  connected: "已连接",
  disconnected: "会话已断开",
  connectionFailed: "远程连接未成功建立",
  offlineTitle: "目标设备当前离线",
  offlineDesc: "请确认目标电脑已开机且 Memento 桌面客户端正在运行，然后重新检测。",
  unsupportedTitle: "需要升级桌面客户端",
  unsupportedDesc: "当前设备未启用或未升级到支持内置 WebRTC 远程桌面的 Memento 桌面端版本。",
  macScreenTitle: "需要开启 macOS「屏幕录制」权限",
  macScreenDesc: "macOS 要求在系统设置中勾选 Memento 后才允许采集远程画面。",
  macScreenSteps: [
    "在目标 Mac 上打开「系统设置」",
    "进入「隐私与安全性」→「屏幕与系统音频录制」",
    "开启 Memento 开关（若提示重启，请重新打开 Memento）",
  ],
  macAccessTitle: "尚未开启 macOS「辅助功能」控制权限",
  macAccessDesc: "画面采集已就绪，但需要勾选辅助功能才能发送鼠标和键盘控制；你也可以先用仅观看模式继续。",
  macAccessSteps: [
    "在目标 Mac 上打开「系统设置」",
    "进入「隐私与安全性」→「辅助功能」",
    "勾选并启用 Memento 后点击下方重新检测",
  ],
  continueViewOnly: "仅观看模式继续",
  tryConnectAnyway: "尝试连接",
  openRemoteTerminal: "打开远程终端",
  recheckPermissions: "重新检测权限",
  statusLoadError: "无法获取设备状态",
  p2pDirect: "P2P 直连",
  turnRelay: "TURN 中继",
  routePending: "协商中",
  gpuHwBadge: "GPU硬编",
  webrtcBadge: "WebRTC",
  limitCpu: "CPU受限",
  limitBandwidth: "带宽受限",
  perfHudToggleAria: "显示或隐藏实时性能诊断面板",
  perfHudTitle: "实时性能诊断",
  perfHudCloseAria: "关闭性能诊断面板",
  perfHudPipeline: "视频管线",
  perfHudResolutionFps: "分辨率与帧率",
  perfHudBitrate: "实时码率",
  perfHudRouteRtt: "通道与延迟",
  perfHudEncodeLatency: "主机编码耗时",
  perfHudDecodeLatency: "解码耗时",
  perfHudStatus: "链路状态",
  perfHudStatusHealthy: "正常",
  displayLabel: "显示器",
  primaryBadge: "主屏",
  qualityAuto: "智能 (最高 3K)",
  qualitySmooth: "流畅 900p",
  qualityHd: "高清 3K",
  qualityUltra: "原画 4K · 60fps",
  qualityMenuAria: "切换清晰度",
  codecModeTitle: "编码模式",
  codecSharpLabel: "低码率文字 (VP9/AV1)",
  codecCompatLabel: "极速 60fps (硬件 HEVC/H.264)",
  codecSwitchedSharp: "已切换为低码率文字编码 (VP9/AV1)",
  codecSwitchedCompat: "已切换为硬件加速 60fps (HEVC/H.264)",
  modeControl: "操控",
  modeViewOnly: "仅观看",
  fitContain: "自适应",
  fitActual: "1:1 原比例",
  audioOn: "开启系统声音",
  audioOff: "静音",
  clipboard: "剪贴板",
  autoClipboardSync: "双向剪贴板自动同步",
  autoClipboardEnabled: "已开启剪贴板自动同步",
  autoClipboardDisabled: "已关闭剪贴板自动同步",
  pushClipboard: "推送本机剪贴板到远端",
  pullClipboard: "拉取远端剪贴板",
  clipboardPushed: "已推送剪贴板到远端",
  clipboardImagePushed: "已推送剪贴板图片到远端",
  clipboardPushFailed: "无法读取本机剪贴板（请确认浏览器权限）",
  clipboardPulled: "已同步远端剪贴板内容",
  clipboardImagePulled: "已同步远端剪贴板图片",
  clipboardPulledEmpty: "远端剪贴板为空",
  copyPulled: "复制到本机",
  copyPulledImage: "复制图片到本机",
  clipboardImageCopyFailed: "当前浏览器暂不支持写入图片剪贴板",
  clipboardImagePreviewAlt: "远端剪贴板图片预览",
  shortcuts: "快捷键",
  swapCmdCtrl: "跨系统 Cmd/Ctrl 互换",
  swapCmdCtrlEnabled: "已开启跨系统 Cmd/Ctrl 互换",
  swapCmdCtrlDisabled: "已关闭跨系统 Cmd/Ctrl 互换",
  wakeDisplay: "唤醒屏幕",
  wakeSent: "已发送唤醒屏幕指令",
  refreshScreen: "刷新画面",
  refreshSent: "已请求刷新远端画面",
  lockScreen: "锁定远端屏幕",
  lockScreenSent: "已发送锁屏指令",
  autoLockOnDisconnect: "断开时自动锁屏",
  autoLockEnabled: "已开启断开时自动锁屏",
  autoLockDisabled: "已关闭断开时自动锁屏",
  privacyScreen: "隐私黑屏",
  privacyScreenEnabled: "已开启远端隐私黑屏",
  privacyScreenDisabled: "已关闭远端隐私黑屏",
  privacyScreenUnsupported: "当前远端设备暂不支持隐私黑屏",
  privacyScreenActiveBadge: "隐私黑屏中",
  showLocalCursor: "显示本地辅助光标",
  showLocalCursorEnabled: "已开启本地辅助光标",
  showLocalCursorDisabled: "已关闭本地辅助光标（仅显示远端单鼠标）",
  sendFile: "发送文件",
  remoteFiles: "远端文件",
  fsParentDir: "上一级",
  fsRefresh: "刷新目录",
  fsUploadHere: "上传到此目录",
  fsSearchPlaceholder: "搜索当前目录文件...",
  fsDownload: "下载",
  fsLoading: "正在读取远端目录...",
  fsEmpty: "当前目录为空",
  fsNoMatches: "没有匹配的文件或文件夹",
  fsUnsupported: "当前远端客户端暂不支持远程文件浏览",
  fsDownloadDone: "文件下载完成",
  fsDownloadFailed: "文件下载失败",
  fsRootHome: "主目录",
  fsRootDesktop: "桌面",
  fsRootDownloads: "下载",
  fsRootDocuments: "文档",
  close: "关闭",
  dropFileTitle: "松开上传文件至远端电脑",
  dropFileHint: "支持最大 50 MB，自动保存到远端下载目录",
  fileTooLarge: "文件超过 50 MB 上限",
  fileSent: "文件已发送至远端",
  fileSendFailed: "文件发送失败",
  cancelTransfer: "取消",
  landscape: "横屏",
  portrait: "竖屏",
  rotateScreen: "切换横竖屏",
  moreActions: "更多功能",
  quickControlsSection: "控制与视图",
  securitySection: "画面与安全",
  inputAndCursorSection: "输入与光标",
  fullscreenEnter: "进入全屏",
  fullscreenExit: "退出全屏",
  touchBarToggle: "切换触屏快捷栏",
  expandToolbar: "展开远控工具栏",
  collapseToolbar: "收起控制台",
  dragToolbarHint: "点击展开 · 左右拖动移位",
  qualityAutoDesc: "按网络自动平衡高清晰度与 60fps",
  qualitySmoothDesc: "弱网与移动流量优先低延迟省带宽",
  qualityHdDesc: "锐利办公文字与高分屏细节",
  qualityUltraDesc: "高码率 4K 60fps 原画观感",
  onlineSwitchHint: "在线 · 点击切换",
  collapseTouchBar: "收起快捷栏",
  expandTouchBar: "展开快捷栏",
  touchKeyboard: "键盘",
  touchTrackpad: "触控板",
  touchDirect: "直点",
  touchScrollLock: "单指滑屏",
  touchScrollLockAria: "开启或关闭单指上下滑动滚动远端页面",
  switchDisplayShort: "切屏",
  switchAppShort: "切窗",
  switchedDisplayToast: "已切换至显示器",
  zoomQuickToggle: "快速缩放",
  leftClick: "左键",
  rightClick: "右键",
  scrollUp: "上滚",
  scrollDown: "下滚",
  keyCopy: "复制",
  keyPaste: "粘贴",
  keyEnter: "回车",
  keyBackspace: "退格",
  arrowUp: "方向上",
  arrowDown: "方向下",
  arrowLeft: "方向左",
  arrowRight: "方向右",
  imeLiveHint: "直接打字即可实时输入到远端（无需点发送）",
  imeLiveBadge: "直输中",
  imeSentEchoPrefix: "已输入",
  imeCloseAria: "收起键盘",
  resetZoom: "重置缩放",
  draggingBadge: "拖拽框选中",
  viewOnlyBanner: "仅观看模式",
  comboHint: "已锁存修饰键，点选下方字母发送组合键",
  endedByHost: "远端主机已结束本次会话",
  sharpnessTitle: "文字锐化（WebGL2 CAS）",
  sharpnessOff: "关闭",
  sharpnessStandard: "标准",
  sharpnessCrisp: "极锐",
  minimizeToBg: "后台",
  minimizeToBgAria: "挂后台运行（保持连接）",
  pipRunningLabel: "后台运行",
  pipRestoreLabel: "恢复全屏",
  pipExpandPreview: "展开画面",
  pipCollapsePill: "折叠为胶囊",
  pipCloseDisconnect: "断开连接",
  pipEnlarge: "放大画中画",
  pipShrink: "标准画中画",
  askAiScreen: "问 AI",
  askAiScreenAria: "截屏并发送给 AI 执事",
  askAiPromptTemplate: "请帮我看看「{device}」当前屏幕上的画面：",
  askAiSentToast: "已将当前画面附加到 AI 执事",
  saveScreenshot: "保存截屏",
  screenshotSavedToast: "远程截屏已保存",
  screenshotFailedToast: "暂无法截取画面，请稍后重试",
  switchDeviceTitle: "切换远程设备",
  currentDeviceBadge: "当前",
  offlineDeviceBadge: "离线",
};

const EN_COPY: ViewerCopy = {
  backToDevices: "Back to Devices",
  remoteDesktop: "Remote Desktop",
  checkingDevice: "Checking remote desktop status",
  checkingSubtitle: "Verifying device availability, displays, and permissions...",
  retryCheck: "Check Again",
  startConnect: "Start Remote Session",
  reconnect: "Reconnect",
  disconnect: "Disconnect",
  connecting: "Establishing encrypted video stream...",
  reconnecting: "Connection unstable, reconnecting...",
  connected: "Connected",
  disconnected: "Session disconnected",
  connectionFailed: "Unable to establish remote session",
  offlineTitle: "Target device is offline",
  offlineDesc: "Make sure the computer is awake and the Memento Desktop app is running, then check again.",
  unsupportedTitle: "Desktop app update required",
  unsupportedDesc: "This device is not running a Memento Desktop version with built-in WebRTC remote desktop support.",
  macScreenTitle: "macOS Screen Recording permission required",
  macScreenDesc: "macOS requires enabling Memento in System Settings before capturing the remote display.",
  macScreenSteps: [
    "Open System Settings on the target Mac",
    "Go to Privacy & Security -> Screen & System Audio Recording",
    "Enable Memento (relaunch Memento if prompted)",
  ],
  macAccessTitle: "macOS Accessibility permission not granted",
  macAccessDesc: "Video streaming is ready, while mouse and keyboard control requires Accessibility permission. You can also continue in view-only mode.",
  macAccessSteps: [
    "Open System Settings on the target Mac",
    "Go to Privacy & Security -> Accessibility",
    "Enable Memento and click Recheck Permissions below",
  ],
  continueViewOnly: "Continue in View-Only Mode",
  tryConnectAnyway: "Try Connecting",
  openRemoteTerminal: "Open Remote Terminal",
  recheckPermissions: "Recheck Permissions",
  statusLoadError: "Failed to load device status",
  p2pDirect: "P2P Direct",
  turnRelay: "TURN Relay",
  routePending: "Negotiating",
  gpuHwBadge: "HW GPU",
  webrtcBadge: "WebRTC",
  limitCpu: "CPU Limited",
  limitBandwidth: "BW Limited",
  perfHudToggleAria: "Toggle live performance diagnostics",
  perfHudTitle: "Live Performance",
  perfHudCloseAria: "Close performance panel",
  perfHudPipeline: "Pipeline",
  perfHudResolutionFps: "Resolution / FPS",
  perfHudBitrate: "Bitrate",
  perfHudRouteRtt: "Route / RTT",
  perfHudEncodeLatency: "Host Encode",
  perfHudDecodeLatency: "Client Decode",
  perfHudStatus: "Link Status",
  perfHudStatusHealthy: "Healthy",
  displayLabel: "Display",
  primaryBadge: "Primary",
  qualityAuto: "Auto (up to 3K)",
  qualitySmooth: "Smooth 900p",
  qualityHd: "HD 3K",
  qualityUltra: "Ultra 4K · 60fps",
  qualityMenuAria: "Select stream quality",
  codecModeTitle: "Codec Mode",
  codecSharpLabel: "Low-Bitrate Text (VP9/AV1)",
  codecCompatLabel: "Smooth 60fps (HW HEVC/H.264)",
  codecSwitchedSharp: "Switched to Low-Bitrate Text codec (VP9/AV1)",
  codecSwitchedCompat: "Switched to Hardware 60fps (HEVC/H.264) codec",
  modeControl: "Control",
  modeViewOnly: "View Only",
  fitContain: "Fit",
  fitActual: "1:1 Actual",
  audioOn: "Unmute remote audio",
  audioOff: "Mute remote audio",
  clipboard: "Clipboard",
  autoClipboardSync: "Auto Clipboard Sync",
  autoClipboardEnabled: "Auto clipboard sync enabled",
  autoClipboardDisabled: "Auto clipboard sync disabled",
  pushClipboard: "Push local clipboard to host",
  pullClipboard: "Pull clipboard from host",
  clipboardPushed: "Local clipboard sent to host",
  clipboardImagePushed: "Clipboard image sent to host",
  clipboardPushFailed: "Unable to read local clipboard (check browser permissions)",
  clipboardPulled: "Remote clipboard synced",
  clipboardImagePulled: "Remote clipboard image synced",
  clipboardPulledEmpty: "Remote clipboard is empty",
  copyPulled: "Copy locally",
  copyPulledImage: "Copy image locally",
  clipboardImageCopyFailed: "Browser does not allow writing image to clipboard",
  clipboardImagePreviewAlt: "Remote clipboard image preview",
  shortcuts: "Shortcuts",
  swapCmdCtrl: "Smart Cmd/Ctrl Swap",
  swapCmdCtrlEnabled: "Cross-OS Cmd/Ctrl swap enabled",
  swapCmdCtrlDisabled: "Cross-OS Cmd/Ctrl swap disabled",
  wakeDisplay: "Wake Display",
  wakeSent: "Wake display command sent",
  refreshScreen: "Refresh Screen",
  refreshSent: "Screen refresh requested",
  lockScreen: "Lock Remote Screen",
  lockScreenSent: "Lock screen command sent",
  autoLockOnDisconnect: "Auto-lock on Disconnect",
  autoLockEnabled: "Auto-lock on disconnect enabled",
  autoLockDisabled: "Auto-lock on disconnect disabled",
  privacyScreen: "Privacy Screen",
  privacyScreenEnabled: "Remote privacy screen enabled",
  privacyScreenDisabled: "Remote privacy screen disabled",
  privacyScreenUnsupported: "Privacy screen is not supported on this host",
  privacyScreenActiveBadge: "Privacy Screen On",
  showLocalCursor: "Show Local Cursor Overlay",
  showLocalCursorEnabled: "Local cursor overlay enabled",
  showLocalCursorDisabled: "Local cursor hidden (single remote cursor)",
  sendFile: "Send File",
  remoteFiles: "Remote Files",
  fsParentDir: "Up",
  fsRefresh: "Refresh",
  fsUploadHere: "Upload Here",
  fsSearchPlaceholder: "Filter files in this folder...",
  fsDownload: "Download",
  fsLoading: "Loading remote directory...",
  fsEmpty: "This folder is empty",
  fsNoMatches: "No matching files or folders",
  fsUnsupported: "Remote file browsing is unavailable on this host",
  fsDownloadDone: "Download complete",
  fsDownloadFailed: "Download failed",
  fsRootHome: "Home",
  fsRootDesktop: "Desktop",
  fsRootDownloads: "Downloads",
  fsRootDocuments: "Documents",
  close: "Close",
  dropFileTitle: "Drop file to send to remote computer",
  dropFileHint: "Up to 50 MB, saved to remote Downloads folder",
  fileTooLarge: "File exceeds 50 MB limit",
  fileSent: "File sent to remote computer",
  fileSendFailed: "File transfer failed",
  cancelTransfer: "Cancel",
  landscape: "Landscape",
  portrait: "Portrait",
  rotateScreen: "Toggle Orientation",
  moreActions: "More Options",
  quickControlsSection: "Controls & View",
  securitySection: "Display & Security",
  inputAndCursorSection: "Input & Cursor",
  fullscreenEnter: "Enter fullscreen",
  fullscreenExit: "Exit fullscreen",
  touchBarToggle: "Toggle touch control bar",
  expandToolbar: "Expand remote toolbar",
  collapseToolbar: "Minimize toolbar",
  dragToolbarHint: "Click to expand · Drag horizontally to move",
  qualityAutoDesc: "Balances clarity and 60fps automatically",
  qualitySmoothDesc: "Prioritizes low latency on constrained links",
  qualityHdDesc: "Crisp text for productivity & HiDPI",
  qualityUltraDesc: "High-bitrate 4K 60fps native clarity",
  onlineSwitchHint: "Online · Click to switch",
  collapseTouchBar: "Collapse touch bar",
  expandTouchBar: "Expand touch bar",
  touchKeyboard: "Keyboard",
  touchTrackpad: "Trackpad",
  touchDirect: "Direct",
  touchScrollLock: "1-Finger Scroll",
  touchScrollLockAria: "Toggle one-finger page scrolling",
  switchDisplayShort: "Screen",
  switchAppShort: "Switch",
  switchedDisplayToast: "Switched to display",
  zoomQuickToggle: "Quick Zoom",
  leftClick: "L-Click",
  rightClick: "R-Click",
  scrollUp: "Scroll Up",
  scrollDown: "Scroll Down",
  keyCopy: "Copy",
  keyPaste: "Paste",
  keyEnter: "Enter",
  keyBackspace: "Bksp",
  arrowUp: "Arrow Up",
  arrowDown: "Arrow Down",
  arrowLeft: "Arrow Left",
  arrowRight: "Arrow Right",
  imeLiveHint: "Type directly — streams live to remote (no Send needed)",
  imeLiveBadge: "Live",
  imeSentEchoPrefix: "Typed",
  imeCloseAria: "Hide keyboard",
  resetZoom: "Reset Zoom",
  draggingBadge: "Dragging",
  viewOnlyBanner: "View Only",
  comboHint: "Modifier latched: tap a key below to send shortcut",
  endedByHost: "Session ended by remote host",
  sharpnessTitle: "Text Sharpness (WebGL2 CAS)",
  sharpnessOff: "Off",
  sharpnessStandard: "Standard",
  sharpnessCrisp: "Crisp",
  minimizeToBg: "Background",
  minimizeToBgAria: "Run in background (keep connected)",
  pipRunningLabel: "Background",
  pipRestoreLabel: "Restore",
  pipExpandPreview: "Show preview",
  pipCollapsePill: "Collapse",
  pipCloseDisconnect: "Disconnect",
  pipEnlarge: "Larger PiP",
  pipShrink: "Standard PiP",
  askAiScreen: "Ask AI",
  askAiScreenAria: "Capture screen and ask AI Butler",
  askAiPromptTemplate: "Please inspect this screenshot from \"{device}\":",
  askAiSentToast: "Current screen attached to AI Butler",
  saveScreenshot: "Save Screenshot",
  screenshotSavedToast: "Remote screenshot saved",
  screenshotFailedToast: "Unable to capture frame right now",
  switchDeviceTitle: "Switch Remote Device",
  currentDeviceBadge: "Active",
  offlineDeviceBadge: "Offline",
};

interface ShortcutPreset {
  id: string;
  label: string;
  keys: string[];
}

const MAC_SHORTCUTS: ShortcutPreset[] = [
  { id: "spotlight", label: "Cmd+Space", keys: ["Meta", "Space"] },
  { id: "copy", label: "Cmd+C", keys: ["Meta", "c"] },
  { id: "paste", label: "Cmd+V", keys: ["Meta", "v"] },
  { id: "switch", label: "Cmd+Tab", keys: ["Meta", "Tab"] },
  { id: "esc", label: "Esc", keys: ["Escape"] },
];

const WIN_SHORTCUTS: ShortcutPreset[] = [
  { id: "win", label: "Win", keys: ["Meta"] },
  { id: "alttab", label: "Alt+Tab", keys: ["Alt", "Tab"] },
  { id: "copy", label: "Ctrl+C", keys: ["Control", "c"] },
  { id: "paste", label: "Ctrl+V", keys: ["Control", "v"] },
  { id: "cad", label: "Ctrl+Alt+Del", keys: ["Control", "Alt", "Delete"] },
  { id: "esc", label: "Esc", keys: ["Escape"] },
];

const QUICK_COMBO_LETTERS = ["C", "V", "A", "X", "Z", "S", "W", "R"] as const;
const FULLSCREEN_LOCK_KEYS = ["Escape", "Tab", "KeyW", "KeyR", "KeyT", "KeyN"];
const CODEC_PREF_STORAGE_KEY = "memento_rd_codec_pref_v2";
const SHARPNESS_STORAGE_KEY = "memento_rd_sharpness_v1";
const TOUCH_MODE_STORAGE_KEY = "memento_rd_touch_mode";
const TOOLBAR_PILL_X_STORAGE_KEY = "memento_rd_toolbar_pill_x_v1";
const IME_SENTINEL = "\u200B";

const STUDIO_BAR_SURFACE: CSSProperties = {
  backgroundColor: "rgba(24, 27, 34, 0.95)",
  border: "1px solid rgba(255, 255, 255, 0.14)",
  color: "#F5F5F7",
  boxShadow: "0 14px 36px rgba(0, 0, 0, 0.44), 0 2px 8px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.13)",
};

const STUDIO_PANEL_SURFACE: CSSProperties = {
  backgroundColor: "rgba(24, 27, 34, 0.97)",
  border: "1px solid rgba(255, 255, 255, 0.14)",
  color: "#F5F5F7",
  boxShadow: "0 22px 54px rgba(0, 0, 0, 0.56), 0 4px 16px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.13)",
};

function clampToolbarPillX(pct: number): number {
  if (!Number.isFinite(pct)) return 50;
  return Math.max(8, Math.min(92, Math.round(pct * 10) / 10));
}

function readStoredToolbarPillX(): number {
  if (typeof window === "undefined") return 50;
  try {
    const raw = window.localStorage?.getItem(TOOLBAR_PILL_X_STORAGE_KEY);
    if (!raw) return 50;
    return clampToolbarPillX(Number(raw));
  } catch {
    return 50;
  }
}

function writeStoredToolbarPillX(pct: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(TOOLBAR_PILL_X_STORAGE_KEY, String(clampToolbarPillX(pct)));
  } catch {
    // Ignore storage errors
  }
}

function formatQualityDesc(q: RemoteDesktopQuality, copy: ViewerCopy): string {
  switch (q) {
    case "smooth":
      return copy.qualitySmoothDesc;
    case "hd":
      return copy.qualityHdDesc;
    case "ultra":
      return copy.qualityUltraDesc;
    default:
      return copy.qualityAutoDesc;
  }
}

type SharpnessPreset = "off" | "standard" | "crisp";

function sharpnessPresetToLevel(preset: SharpnessPreset): number | null {
  if (preset === "off") return 0;
  if (preset === "crisp") return 0.85;
  return null;
}

function readStoredSharpnessPreset(): SharpnessPreset {
  if (typeof window === "undefined") return "standard";
  try {
    const raw = window.localStorage?.getItem(SHARPNESS_STORAGE_KEY);
    if (raw === "off" || raw === "standard" || raw === "crisp") return raw;
    return "standard";
  } catch {
    return "standard";
  }
}

function writeStoredSharpnessPreset(preset: SharpnessPreset): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(SHARPNESS_STORAGE_KEY, preset);
  } catch {
    // Ignore storage errors
  }
}

function readStoredTouchInputMode(): TouchInputMode {
  if (typeof window === "undefined") return "direct";
  try {
    const raw = window.localStorage?.getItem(TOUCH_MODE_STORAGE_KEY);
    if (raw === "trackpad" || raw === "direct") return raw;
    return "direct";
  } catch {
    return "direct";
  }
}

function writeStoredTouchInputMode(mode: TouchInputMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(TOUCH_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

function readStoredCodecPreference(): RemoteDesktopCodecPreference {
  if (typeof window === "undefined") return "compat";
  try {
    const raw = window.localStorage?.getItem(CODEC_PREF_STORAGE_KEY);
    if (!raw) return "compat";
    return normalizeRemoteDesktopCodecPreference(raw);
  } catch {
    return "compat";
  }
}

function writeStoredCodecPreference(pref: RemoteDesktopCodecPreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(CODEC_PREF_STORAGE_KEY, pref);
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function formatBitrateMbps(kbps: number | null): string | null {
  if (kbps === null || !Number.isFinite(kbps) || kbps <= 0) return null;
  if (kbps >= 1000) {
    return `${(kbps / 1000).toFixed(1)} Mbps`;
  }
  return `${Math.round(kbps)} kbps`;
}

function formatBitrateCompact(kbps: number | null): string | null {
  if (kbps === null || !Number.isFinite(kbps) || kbps <= 0) return null;
  if (kbps >= 1000) {
    return `${(kbps / 1000).toFixed(1)}Mbps`;
  }
  return `${Math.round(kbps)}kbps`;
}

function formatEncoderLabel(
  encoder: string | null | undefined,
  codec: string | null | undefined,
): string | null {
  const cleanCodec = codec?.trim() || null;
  const raw = encoder?.trim() || "";
  if (!raw) return cleanCodec;

  const lower = raw.toLowerCase();
  if (lower === "h264_videotoolbox" || lower === "videotoolbox") {
    return `VideoToolbox ${cleanCodec || "H.264"}`;
  }
  if (lower === "hevc_videotoolbox") {
    return "VideoToolbox H.265";
  }
  if (lower === "h264_nvenc" || lower === "nvenc") {
    return `NVENC ${cleanCodec || "H.264"}`;
  }
  if (lower === "hevc_nvenc") {
    return "NVENC H.265";
  }
  if (lower === "h264_qsv" || lower === "qsv") {
    return `QuickSync ${cleanCodec || "H.264"}`;
  }
  if (lower === "hevc_qsv") {
    return "QuickSync H.265";
  }
  if (lower === "h264_amf" || lower === "amf") {
    return `AMF ${cleanCodec || "H.264"}`;
  }
  if (lower === "h264_mf" || lower === "mf") {
    return `MediaFoundation ${cleanCodec || "H.264"}`;
  }
  if (lower === "libx264") {
    return "x264 H.264";
  }
  if (cleanCodec && !lower.includes(cleanCodec.toLowerCase())) {
    return `${raw} ${cleanCodec}`;
  }
  return raw;
}

function formatQualityLimitationLabel(
  reason: string | null | undefined,
  copy: ViewerCopy,
): string | null {
  const normalized = reason?.trim().toLowerCase();
  if (normalized === "cpu") return copy.limitCpu;
  if (normalized === "bandwidth") return copy.limitBandwidth;
  return null;
}

type ToolbarPopover = "display" | "devices" | "quality" | "clipboard" | "shortcuts" | "more" | null;
type TouchInputMode = "trackpad" | "direct";

interface LatchedModifiers {
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

const EMPTY_LATCH: LatchedModifiers = { ctrl: false, meta: false, alt: false, shift: false };

interface ActiveFileUiState {
  transferId: string;
  direction: "upload" | "download";
  name: string;
  transferredBytes: number;
  totalBytes: number;
  status: "active" | "done" | "error";
  savedPath?: string;
  error?: string;
  cancel: () => void;
}

interface PulledClipboardImageState {
  mime: RemoteDesktopClipboardImageMime;
  dataUrl: string;
  b64: string;
}

function computeBytesDigest(bytes: Uint8Array, mime: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ b, 0x85ebca6b);
  }
  return `${mime}:${bytes.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

async function computeBlobDigest(blob: Blob, mime: string): Promise<string | null> {
  try {
    if (typeof blob.arrayBuffer === "function") {
      const buf = await blob.arrayBuffer();
      return computeBytesDigest(new Uint8Array(buf), mime);
    }
    return `${mime}:${blob.size}`;
  } catch {
    return null;
  }
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatFsRootLabel(label: string, copy: ViewerCopy): string {
  const normalized = label.trim().toLowerCase();
  if (normalized === "home" || normalized === "主目录") return copy.fsRootHome;
  if (normalized === "desktop" || normalized === "桌面") return copy.fsRootDesktop;
  if (normalized === "downloads" || normalized === "download" || normalized === "下载") {
    return copy.fsRootDownloads;
  }
  if (normalized === "documents" || normalized === "document" || normalized === "文档") {
    return copy.fsRootDocuments;
  }
  return label;
}

function isMacPlatform(platform?: string, deviceName?: string): boolean {
  const src = `${platform ?? ""} ${deviceName ?? ""}`.toLowerCase();
  return src.includes("darwin") || src.includes("mac");
}

function detectViewerIsMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const src = `${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
  return src.includes("mac") && !src.includes("iphone") && !src.includes("ipad");
}

function mouseButtonFromNumber(btn: number): RemoteDesktopMouseButton {
  if (btn === 2) return "right";
  if (btn === 1) return "middle";
  return "left";
}

function detectTouchDevice(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    if (window.matchMedia("(pointer: coarse)").matches) return true;
    if (window.matchMedia("(pointer: fine)").matches) return false;
  }
  return typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
}

function shouldInterceptRemoteKey(e: KeyboardEvent): boolean {
  const key = e.key;
  if (key === "Tab" || key === "Backspace" || key === "Escape" || key === " " || key.startsWith("Arrow")) {
    return true;
  }
  if (/^F([1-9]|1[0-2])$/.test(key)) return true;
  if (e.metaKey || e.ctrlKey) {
    const lower = key.toLowerCase();
    if (["a", "c", "v", "x", "z", "y", "s", "f", "r", "w", "t", "l", "p", "k"].includes(lower)) {
      return true;
    }
  }
  if (e.altKey && key === "Tab") return true;
  return false;
}

function formatQualityLabel(quality: RemoteDesktopQuality, copy: ViewerCopy): string {
  switch (quality) {
    case "smooth":
      return copy.qualitySmooth;
    case "hd":
      return copy.qualityHd;
    case "ultra":
      return copy.qualityUltra;
    case "auto":
    default:
      return copy.qualityAuto;
  }
}

export function RemoteDesktopViewer({
  deviceId,
  initialDeviceName,
  initialViewOnly = false,
  autoConnect = true,
  initialTouchMode,
  backHref,
  backgroundMode = false,
  portalManaged = false,
  onMinimizeToBackground,
  onRestoreFromBackground,
  onSwitchDevice,
  onExitSession,
  availableDevices,
  clientFactory,
}: RemoteDesktopViewerProps) {
  const { locale } = useI18n();
  const { devices: contextDevices } = useDevice();
  const isEn = locale === "en-US";
  const copy = isEn ? EN_COPY : ZH_COPY;

  const safeBackHref = useMemo(() => resolveSafeRemoteBackHref(backHref), [backHref]);
  const backLabel = useMemo(() => formatRemoteBackLabel(safeBackHref, isEn), [isEn, safeBackHref]);
  const switcherDevices = useMemo(() => {
    const raw = availableDevices ?? contextDevices ?? [];
    const recentOrder = readRecentRemoteDeviceIds();
    const recentRank = new Map<string, number>();
    recentOrder.forEach((id, idx) => recentRank.set(id, idx));
    return [...raw].sort((a, b) => {
      const aId = a.device_id || a.id;
      const bId = b.device_id || b.id;
      if (aId === deviceId && bId !== deviceId) return -1;
      if (bId === deviceId && aId !== deviceId) return 1;
      const aOn = Boolean(a.online);
      const bOn = Boolean(b.online);
      if (aOn !== bOn) return aOn ? -1 : 1;
      const aRank = recentRank.get(aId) ?? Number.MAX_SAFE_INTEGER;
      const bRank = recentRank.get(bId) ?? Number.MAX_SAFE_INTEGER;
      if (aRank !== bRank) return aRank - bRank;
      return (a.name || aId).localeCompare(b.name || bId);
    });
  }, [availableDevices, contextDevices, deviceId]);
  const canSwitchDevices = useMemo(
    () =>
      switcherDevices.length > 1 ||
      (switcherDevices.length === 1 &&
        (switcherDevices[0]!.device_id || switcherDevices[0]!.id) !== deviceId),
    [deviceId, switcherDevices],
  );

  // Hide mobile native TabBar, dim status bar, and enable edge-to-edge immersive shell ONLY when foregrounded
  useMobileOverlay(!backgroundMode, { bg: "#0B0D10", immersive: true });

  const isTouchDevice = useMemo(
    () => (initialTouchMode !== undefined ? initialTouchMode : detectTouchDevice()),
    [initialTouchMode],
  );
  const viewerIsMac = useMemo(() => detectViewerIsMac(), []);

  // Allow free rotation on mobile while viewer is foregrounded, restore portrait when backgrounded or unmounted
  useEffect(() => {
    if (!isTouchDevice || backgroundMode) {
      if (isTouchDevice) setMobileOrientation("portrait");
      return;
    }
    setMobileOrientation("auto");
    return () => {
      setMobileOrientation("portrait");
    };
  }, [backgroundMode, isTouchDevice]);

  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() =>
    typeof window !== "undefined"
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1024, height: 768 },
  );
  const [virtualLandscape, setVirtualLandscape] = useState(false);
  const [keyboardInsetPx, setKeyboardInsetPx] = useState(0);

  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [deviceStatus, setDeviceStatus] = useState<RemoteDesktopDeviceStatus | null>(null);
  const [statusRefreshTick, setStatusRefreshTick] = useState(0);

  const [connectionState, setConnectionState] = useState<RemoteDesktopConnectionState>("idle");
  const [connectionDetail, setConnectionDetail] = useState<string | null>(null);
  const [displays, setDisplays] = useState<RemoteDesktopDisplayInfo[]>([]);
  const [activeDisplayId, setActiveDisplayId] = useState<string | undefined>(undefined);
  const [permissions, setPermissions] = useState<RemoteDesktopPermissions | undefined>(undefined);
  const [platform, setPlatform] = useState<string | undefined>(undefined);
  const [telemetry, setTelemetry] = useState<RemoteDesktopTelemetry>({
    rttMs: null,
    fps: null,
    bitrateKbps: null,
    codec: null,
    connectionType: "unknown",
    width: null,
    height: null,
    dataChannelOpen: false,
    pipeline: "webrtc",
    encoder: null,
    qualityLimitationReason: null,
    encodeMs: null,
  });
  const [nativeVideoActive, setNativeVideoActive] = useState(false);
  const [nativeVideoInfo, setNativeVideoInfo] = useState<{
    codec?: RemoteDesktopNativeVideoCodec;
    encoder?: string;
    cursorEmbedded?: boolean;
  } | null>(null);

  const [quality, setQuality] = useState<RemoteDesktopQuality>(() => readStoredRemoteQuality());
  const [codecPreference, setCodecPreferenceState] = useState<RemoteDesktopCodecPreference>(() =>
    readStoredCodecPreference(),
  );
  const [sharpnessPreset, setSharpnessPreset] = useState<SharpnessPreset>(() =>
    readStoredSharpnessPreset(),
  );
  const sharpnessPresetRef = useRef<SharpnessPreset>(sharpnessPreset);
  const [pipCollapsed, setPipCollapsed] = useState<boolean>(() => isTouchDevice);
  const [pipLarge, setPipLarge] = useState<boolean>(false);
  const [pipPos, setPipPos] = useState<{ x: number; y: number } | null>(null);
  const pipDragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const prevBackgroundModeRef = useRef<boolean>(backgroundMode);
  const preBackgroundCustomFpsRef = useRef<number | null | undefined>(undefined);
  const customMaxFpsRef = useRef<number | null>(null);
  const lastInteractionAtRef = useRef<number>(0);
  const lastNativeAckSentAtRef = useRef<number>(0);
  const latestNativeDecodeMsRef = useRef<number | null>(null);
  const decodeTelemetryVisibleRef = useRef<boolean>(false);
  const [nativePipelineEngine, setNativePipelineEngine] = useState<"worker" | "main" | null>(null);
  const [nativeDecodeMs, setNativeDecodeMs] = useState<number | null>(null);
  const [viewOnly, setViewOnly] = useState<boolean>(initialViewOnly);
  const [fitMode, setFitMode] = useState<"contain" | "actual">(() => readStoredFitMode());
  const [audioEnabled, setAudioEnabled] = useState<boolean>(() => readStoredAudioEnabled());
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [immersiveFullscreen, setImmersiveFullscreen] = useState(false);
  const [activePopover, setActivePopover] = useState<ToolbarPopover>(null);
  const [perfHudOpen, setPerfHudOpen] = useState(false);
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false);
  const [toolbarHovered, setToolbarHovered] = useState(false);
  const [toolbarPillX, setToolbarPillX] = useState<number>(() => readStoredToolbarPillX());
  const toolbarDragRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startClientX: number;
    startPct: number;
    moved: boolean;
    suppressClickUntil: number;
  }>({
    active: false,
    pointerId: null,
    startClientX: 0,
    startPct: 50,
    moved: false,
    suppressClickUntil: 0,
  });

  const [clipboardSyncEnabled, setClipboardSyncEnabled] = useState<boolean>(!initialViewOnly);
  const [autoLockEnabled, setAutoLockEnabled] = useState(false);
  const [privacyScreenEnabled, setPrivacyScreenEnabled] = useState(false);
  const [showLocalCursorOverride, setShowLocalCursorOverride] = useState<boolean | null>(null);
  const [remoteCursorShape, setRemoteCursorShape] = useState<RemoteDesktopCursorShape>("default");
  const [swapCmdCtrlOverride, setSwapCmdCtrlOverride] = useState<boolean | null>(null);

  const [fsBrowserOpen, setFsBrowserOpen] = useState(false);
  const [fsLoading, setFsLoading] = useState(false);
  const [fsError, setFsError] = useState<string | null>(null);
  const [fsCurrentPath, setFsCurrentPath] = useState("");
  const [fsParentPath, setFsParentPath] = useState<string | undefined>(undefined);
  const [fsRoots, setFsRoots] = useState<RemoteDesktopFsRoot[]>([]);
  const [fsEntries, setFsEntries] = useState<RemoteDesktopFsEntry[]>([]);
  const [fsSearch, setFsSearch] = useState("");

  const [touchBarEnabled, setTouchBarEnabled] = useState<boolean>(() =>
    initialTouchMode !== undefined ? initialTouchMode : detectTouchDevice(),
  );
  const touchBarEnabledRef = useRef<boolean>(touchBarEnabled);
  const [touchBarCollapsed, setTouchBarCollapsed] = useState(false);
  const [touchInputMode, setTouchInputMode] = useState<TouchInputMode>(() => readStoredTouchInputMode());
  const [touchScrollLock, setTouchScrollLock] = useState<boolean>(() => readStoredTouchScrollLock());
  const [virtualCursor, setVirtualCursor] = useState<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const [videoMetrics, setVideoMetrics] = useState<{
    width: number;
    height: number;
    videoWidth: number;
    videoHeight: number;
  }>({ width: 0, height: 0, videoWidth: 0, videoHeight: 0 });
  const [isTrackpadDragging, setIsTrackpadDragging] = useState(false);
  const [zoomScale, setZoomScale] = useState(1);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [latchedModifiers, setLatchedModifiers] = useState<LatchedModifiers>(EMPTY_LATCH);
  const [imeOpen, setImeOpen] = useState(false);
  const [imeComposing, setImeComposing] = useState(false);
  const [imeLiveEcho, setImeLiveEcho] = useState<string | null>(null);

  const [pulledClipboard, setPulledClipboard] = useState<string | null>(null);
  const [pulledClipboardImage, setPulledClipboardImage] = useState<PulledClipboardImageState | null>(null);
  const [toast, setToast] = useState<{ level: "info" | "warn" | "error"; text: string } | null>(null);
  const [isFileDragActive, setIsFileDragActive] = useState(false);
  const [fileTransfer, setFileTransfer] = useState<ActiveFileUiState | null>(null);

  const [nativeCanvasKey, setNativeCanvasKey] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const zoomLayerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const nativeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const transferredCanvasesRef = useRef<WeakSet<HTMLCanvasElement> | null>(null);
  const nativeVideoActiveRef = useRef(false);
  const webCodecsPipelineRef = useRef<NativeVideoPipelineLike | null>(null);
  const nativeAckTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const dragRingRef = useRef<HTMLDivElement | null>(null);
  const rippleOuterRef = useRef<HTMLDivElement | null>(null);
  const rippleRingRef = useRef<HTMLDivElement | null>(null);
  const rippleInnerRef = useRef<HTMLSpanElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const clientRef = useRef<RemoteDesktopClientLike | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const virtualCursorRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const autoConnectStartedRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchRippleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollInertiaRef = useRef<{
    rafId: number | null;
    vx: number;
    vy: number;
    accumX: number;
    accumY: number;
    lastTs: number;
    target: { x: number; y: number };
    displayId: string | undefined;
  }>({
    rafId: null,
    vx: 0,
    vy: 0,
    accumX: 0,
    accumY: 0,
    lastTs: 0,
    target: { x: 0.5, y: 0.5 },
    displayId: undefined,
  });
  const imeEchoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imeOpenRef = useRef(false);
  const imeComposingRef = useRef(false);
  const lastImeFlushRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const fileClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomScaleRef = useRef(1);
  const panOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragDepthRef = useRef(0);
  const lastSyncedClipboardRef = useRef<string | null>(null);
  const lastSyncedClipboardImageRef = useRef<string | null>(null);
  const prePasteInFlightRef = useRef(false);
  const pendingPasteCodeRef = useRef<string | null>(null);
  const pendingPasteKeyUpRef = useRef<{
    code: string;
    key: string;
    modifiers?: RemoteDesktopModifiers;
  } | null>(null);
  const uploadTargetDirRef = useRef<string | undefined>(undefined);
  const fsListReqSeqRef = useRef(0);

  const touchGestureRef = useRef<{
    mode: "none" | "single" | "pinch";
    startX: number;
    startY: number;
    startNormX: number;
    startNormY: number;
    startInside: boolean;
    lastX: number;
    lastY: number;
    startTime: number;
    moved: boolean;
    dragging: boolean;
    longPressTriggered: boolean;
    longPressTimer: ReturnType<typeof setTimeout> | null;
    lastTapTime: number;
    lastTapX: number;
    lastTapY: number;
    lastTouchEndAt: number;
    pinchStartDist: number;
    pinchStartScale: number;
    pinchStartMidX: number;
    pinchStartMidY: number;
    pinchLastMidX: number;
    pinchLastMidY: number;
    twoFingerMoved: boolean;
    twoFingerStartTime: number;
    twoFingerIsZoom: boolean;
    twoFingerIntent: "pending" | "scroll" | "zoom";
    scrollAccumX: number;
    scrollAccumY: number;
    scrollVelX: number;
    scrollVelY: number;
    lastScrollAt: number;
    lastScrollTarget: { x: number; y: number };
    zoomPanDirty: boolean;
  }>({
    mode: "none",
    startX: 0,
    startY: 0,
    startNormX: 0.5,
    startNormY: 0.5,
    startInside: false,
    lastX: 0,
    lastY: 0,
    startTime: 0,
    moved: false,
    dragging: false,
    longPressTriggered: false,
    longPressTimer: null,
    lastTapTime: 0,
    lastTapX: 0,
    lastTapY: 0,
    lastTouchEndAt: 0,
    pinchStartDist: 0,
    pinchStartScale: 1,
    pinchStartMidX: 0,
    pinchStartMidY: 0,
    pinchLastMidX: 0,
    pinchLastMidY: 0,
    twoFingerMoved: false,
    twoFingerStartTime: 0,
    twoFingerIsZoom: false,
    twoFingerIntent: "pending",
    scrollAccumX: 0,
    scrollAccumY: 0,
    scrollVelX: 0,
    scrollVelY: 0,
    lastScrollAt: 0,
    lastScrollTarget: { x: 0.5, y: 0.5 },
    zoomPanDirty: false,
  });

  const displayName = deviceStatus?.device_name || initialDeviceName || deviceId.slice(0, 12);
  const effectivePlatform = platform || deviceStatus?.platform;
  const hostIsMac = isMacPlatform(effectivePlatform, displayName);
  const effectivePermissions = permissions ?? deviceStatus?.permissions;
  const effectiveFullscreen = isFullscreen || immersiveFullscreen;

  const swapCmdCtrl =
    swapCmdCtrlOverride !== null
      ? swapCmdCtrlOverride
      : Boolean(effectivePlatform && viewerIsMac !== hostIsMac);

  // Show the 0ms native local OS cursor (synced to remoteCursorShape) whenever:
  // 1. A v1.0.315+ Windows/macOS host negotiated `hideHostCursor: true` and advertises `cursorEmbedded: false`
  //    (zero double cursor + zero video round-trip cursor lag, matching RustDesk/Parsec); OR
  // 2. A legacy Windows native-capture host (<= v1.0.301) does not composite cursors and omits `cursorEmbedded`.
  // When `cursorEmbedded === true` (mobile touch, view-only, or older hosts that bake cursor into video),
  // keep the local cursor hidden so there is never a double-cursor ghost.
  const autoLocalCursorForNativeHost = Boolean(
    nativeVideoActive &&
      (nativeVideoInfo?.cursorEmbedded === false ||
        (!hostIsMac && nativeVideoInfo?.cursorEmbedded !== true)),
  );
  const showLocalCursor =
    showLocalCursorOverride !== null
      ? showLocalCursorOverride
      : autoLocalCursorForNativeHost;

  const isRealLandscape = viewportSize.width > viewportSize.height;
  const isEffectiveLandscape = virtualLandscape || isRealLandscape;
  const isCompactTopBar = !virtualLandscape && viewportSize.width > 0 && viewportSize.width < 640;
  // Avoid expensive real-time backdrop-filter Gaussian blur readbacks over live 60fps 2.5K/4K
  // WebGL2/video surfaces across desktop & mobile (cuts Chromium/Electron Metal gpu-process CPU
  // by ~25% while keeping sleek Apple frosted dark surfaces with zero VSync compositor contention).
  const disableVideoBackdropBlur =
    isTouchDevice || isCompactTopBar || nativeVideoActive || connectionState === "connected";
  const glassBackdrop = useCallback(
    (blurCss: string): CSSProperties =>
      disableVideoBackdropBlur
        ? {}
        : {
            backdropFilter: blurCss,
            WebkitBackdropFilter: blurCss,
          },
    [disableVideoBackdropBlur],
  );

  const missingScreenRecording = Boolean(
    hostIsMac && effectivePermissions && effectivePermissions.screenRecording !== "granted",
  );
  const missingAccessibility = Boolean(
    hostIsMac &&
      effectivePermissions &&
      effectivePermissions.screenRecording === "granted" &&
      !effectivePermissions.accessibility,
  );
  const hasAnyLatch =
    latchedModifiers.ctrl || latchedModifiers.meta || latchedModifiers.alt || latchedModifiers.shift;

  const showToast = useCallback((level: "info" | "warn" | "error", text: string) => {
    setToast({ level, text });
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3200);
  }, []);

  const hideTouchRipple = useCallback(() => {
    if (touchRippleTimerRef.current !== null) {
      clearTimeout(touchRippleTimerRef.current);
      touchRippleTimerRef.current = null;
    }
    const outer = rippleOuterRef.current;
    if (outer) {
      outer.style.display = "none";
      outer.removeAttribute("data-testid");
      outer.removeAttribute("data-ripple-kind");
    }
  }, []);

  // Zero-rerender DOM ripple feedback so every mobile tap stays 100% free of React reconciliation
  const showTouchRipple = useCallback(
    (x: number, y: number, kind: "left" | "double" | "right") => {
      const outer = rippleOuterRef.current;
      const ring = rippleRingRef.current;
      const inner = rippleInnerRef.current;
      if (!outer || !ring) return;
      const media = nativeVideoActiveRef.current ? nativeCanvasRef.current : videoRef.current;
      const boxW =
        media?.clientWidth ||
        videoMetrics.width ||
        (virtualLandscape ? viewportSize.height : viewportSize.width) ||
        1920;
      const boxH =
        media?.clientHeight ||
        videoMetrics.height ||
        (virtualLandscape ? viewportSize.width : viewportSize.height) ||
        1080;
      const vw =
        (media instanceof HTMLCanvasElement ? media.width : media?.videoWidth) ||
        videoMetrics.videoWidth ||
        telemetry.width ||
        boxW;
      const vh =
        (media instanceof HTMLCanvasElement ? media.height : media?.videoHeight) ||
        videoMetrics.videoHeight ||
        telemetry.height ||
        boxH;
      const pct = mapVideoNormalizedToElementPercent(
        x,
        y,
        { left: 0, top: 0, width: boxW, height: boxH },
        vw,
        vh,
        fitMode,
      );
      outer.style.left = `${pct.leftPct.toFixed(3)}%`;
      outer.style.top = `${pct.topPct.toFixed(3)}%`;
      outer.style.display = "block";
      outer.setAttribute("data-testid", "rd-touch-ripple");
      outer.setAttribute("data-ripple-kind", kind);
      ring.style.border = `2px solid ${
        kind === "right" ? "var(--aurora-accent)" : "rgba(255, 255, 255, 0.9)"
      }`;
      ring.style.backgroundColor =
        kind === "right" ? "var(--aurora-accent-soft)" : "rgba(255, 255, 255, 0.16)";
      ring.classList.remove("animate-ping");
      void ring.offsetWidth;
      ring.classList.add("animate-ping");
      if (inner) {
        inner.style.display = kind === "double" ? "block" : "none";
      }
      if (touchRippleTimerRef.current !== null) clearTimeout(touchRippleTimerRef.current);
      touchRippleTimerRef.current = setTimeout(() => {
        touchRippleTimerRef.current = null;
        hideTouchRipple();
      }, 420);
    },
    [
      fitMode,
      hideTouchRipple,
      telemetry.height,
      telemetry.width,
      videoMetrics.height,
      videoMetrics.videoHeight,
      videoMetrics.videoWidth,
      videoMetrics.width,
      viewportSize.height,
      viewportSize.width,
      virtualLandscape,
    ],
  );

  const stopScrollInertia = useCallback(() => {
    const inertia = scrollInertiaRef.current;
    if (inertia.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(inertia.rafId);
    }
    inertia.rafId = null;
    inertia.vx = 0;
    inertia.vy = 0;
    inertia.accumX = 0;
    inertia.accumY = 0;
  }, []);

  const startScrollInertia = useCallback(
    (vx: number, vy: number, target: { x: number; y: number }, displayId: string | undefined) => {
      stopScrollInertia();
      if (typeof requestAnimationFrame !== "function") return;
      const speed = Math.hypot(vx, vy);
      if (!Number.isFinite(speed) || speed < 0.22) return;
      const inertia = scrollInertiaRef.current;
      // Clamp peak flick velocity so a vigorous swipe feels crisp without overshooting pages wildly
      const maxSpeed = 9.5;
      const scale = speed > maxSpeed ? maxSpeed / speed : 1;
      inertia.vx = vx * scale;
      inertia.vy = vy * scale;
      inertia.accumX = 0;
      inertia.accumY = 0;
      inertia.target = target;
      inertia.displayId = displayId;
      inertia.lastTs = typeof performance !== "undefined" ? performance.now() : Date.now();

      const step = (ts: number) => {
        if (inertia.rafId === null) return;
        const now = Number.isFinite(ts) ? ts : Date.now();
        const dt = Math.max(4, Math.min(32, now - inertia.lastTs));
        inertia.lastTs = now;
        inertia.accumX += inertia.vx * dt;
        inertia.accumY += inertia.vy * dt;
        const emitX = Math.trunc(inertia.accumX);
        const emitY = Math.trunc(inertia.accumY);
        if (emitX !== 0 || emitY !== 0) {
          inertia.accumX -= emitX;
          inertia.accumY -= emitY;
          clientRef.current?.sendInput({
            type: "mouse_wheel",
            x: inertia.target.x,
            y: inertia.target.y,
            deltaX: emitX,
            deltaY: emitY,
            displayId: inertia.displayId,
          });
        }
        const decay = Math.pow(0.91, dt / 16.67);
        inertia.vx *= decay;
        inertia.vy *= decay;
        if (Math.hypot(inertia.vx, inertia.vy) < 0.08) {
          inertia.rafId = null;
          return;
        }
        inertia.rafId = requestAnimationFrame(step);
      };

      inertia.rafId = requestAnimationFrame(step);
    },
    [stopScrollInertia],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
      if (touchRippleTimerRef.current !== null) clearTimeout(touchRippleTimerRef.current);
      if (imeEchoTimerRef.current !== null) clearTimeout(imeEchoTimerRef.current);
      if (fileClearTimerRef.current !== null) clearTimeout(fileClearTimerRef.current);
      stopScrollInertia();
    };
  }, [stopScrollInertia]);

  // Track viewport size and clear virtual 90° rotation automatically if OS enters native landscape
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleViewportChange = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      setViewportSize({ width: w, height: h });
      if (w > h) {
        setVirtualLandscape(false);
      }
    };
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("orientationchange", handleViewportChange);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("orientationchange", handleViewportChange);
    };
  }, []);

  // Track mobile soft keyboard height via VisualViewport so touch bar docks flush above keyboard
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const syncKeyboardInset = () => {
      const inset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setKeyboardInsetPx(inset >= 80 ? inset : 0);
    };
    vv.addEventListener("resize", syncKeyboardInset);
    vv.addEventListener("scroll", syncKeyboardInset);
    return () => {
      vv.removeEventListener("resize", syncKeyboardInset);
      vv.removeEventListener("scroll", syncKeyboardInset);
    };
  }, []);

  const getActiveMediaElement = useCallback((): HTMLCanvasElement | HTMLVideoElement | null => {
    return nativeVideoActiveRef.current ? nativeCanvasRef.current : videoRef.current;
  }, []);

  const getMediaIntrinsicSize = useCallback(
    (el: HTMLCanvasElement | HTMLVideoElement | null): { width: number; height: number } => {
      if (!el) return { width: 0, height: 0 };
      if (typeof HTMLVideoElement !== "undefined" && el instanceof HTMLVideoElement) {
        return { width: el.videoWidth || 0, height: el.videoHeight || 0 };
      }
      if ("videoWidth" in el && typeof el.videoWidth === "number") {
        return { width: el.videoWidth || 0, height: el.videoHeight || 0 };
      }
      const canvas = el as HTMLCanvasElement;
      if (canvas === nativeCanvasRef.current) {
        const metrics = webCodecsPipelineRef.current?.getMetrics();
        if (metrics && metrics.width > 0 && metrics.height > 0) {
          return { width: metrics.width, height: metrics.height };
        }
      }
      return { width: canvas.width || 0, height: canvas.height || 0 };
    },
    [],
  );

  // Measure live <video> or native <canvas> layout box & media dimensions for 0px-error virtual cursor placement
  const syncVideoMetrics = useCallback(() => {
    const media = getActiveMediaElement();
    if (!media) return;
    const width = media.clientWidth || 0;
    const height = media.clientHeight || 0;
    const intrinsic = getMediaIntrinsicSize(media);
    const videoWidth = intrinsic.width;
    const videoHeight = intrinsic.height;
    setVideoMetrics((prev) => {
      if (
        prev.width === width &&
        prev.height === height &&
        prev.videoWidth === videoWidth &&
        prev.videoHeight === videoHeight
      ) {
        return prev;
      }
      return { width, height, videoWidth, videoHeight };
    });
  }, [getActiveMediaElement, getMediaIntrinsicSize]);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const video = videoRef.current;
    const canvas = nativeCanvasRef.current;
    if (!video && !canvas) return;
    const ro = new ResizeObserver(() => {
      syncVideoMetrics();
      const activeCanvas = nativeCanvasRef.current;
      const cssW = activeCanvas?.clientWidth ?? 0;
      const cssH = activeCanvas?.clientHeight ?? 0;
      if (cssW > 0 && cssH > 0) {
        webCodecsPipelineRef.current?.setViewportSize(cssW, cssH);
      } else {
        webCodecsPipelineRef.current?.refreshViewportSize();
      }
    });
    if (video) ro.observe(video);
    if (canvas) ro.observe(canvas);
    return () => ro.disconnect();
  }, [connectionState, fitMode, nativeCanvasKey, nativeVideoActive, syncVideoMetrics, virtualLandscape]);

  const teardownNativePipeline = useCallback((remountTransferredCanvas = true) => {
    if (nativeAckTimerRef.current !== null) {
      clearInterval(nativeAckTimerRef.current);
      nativeAckTimerRef.current = null;
    }
    lastNativeAckSentAtRef.current = 0;
    latestNativeDecodeMsRef.current = null;
    if (webCodecsPipelineRef.current) {
      webCodecsPipelineRef.current.dispose();
      webCodecsPipelineRef.current = null;
    }
    setNativePipelineEngine(null);
    setNativeDecodeMs(null);
    const canvas = nativeCanvasRef.current;
    if (remountTransferredCanvas && canvas && transferredCanvasesRef.current?.has(canvas)) {
      setNativeCanvasKey((k) => k + 1);
    }
  }, []);

  const startNativePipeline = useCallback(() => {
    const canvas = nativeCanvasRef.current;
    if (!canvas) return;
    teardownNativePipeline(false);
    if (transferredCanvasesRef.current?.has(canvas)) {
      setNativeCanvasKey((k) => k + 1);
      return;
    }
    const initialSharpness = sharpnessPresetToLevel(sharpnessPresetRef.current);
    const pipelineOptions = {
      canvas,
      zoomScale: zoomScaleRef.current,
      ...(initialSharpness !== null ? { sharpness: initialSharpness } : {}),
      onRequestKeyframe: () => {
        clientRef.current?.requestKeyframe?.();
      },
      onDimensionsChange: () => {
        syncVideoMetrics();
      },
      onFatalError: (errMsg: string) => {
        teardownNativePipeline();
        nativeVideoActiveRef.current = false;
        setNativeVideoActive(false);
        setNativeVideoInfo(null);
        clientRef.current?.requestNativeVideoFallback?.(errMsg);
      },
    };
    let pipeline: NativeVideoPipelineLike;
    let engineMode: "worker" | "main" = "main";
    if (canUseWebCodecsWorker()) {
      try {
        pipeline = new WebCodecsWorkerPipeline(pipelineOptions);
        engineMode = "worker";
        if (!transferredCanvasesRef.current) {
          transferredCanvasesRef.current = new WeakSet();
        }
        transferredCanvasesRef.current.add(canvas);
      } catch {
        pipeline = new WebCodecsVideoPipeline(pipelineOptions);
      }
    } else {
      pipeline = new WebCodecsVideoPipeline(pipelineOptions);
    }
    setNativePipelineEngine(engineMode);
    const initialCssW = canvas.clientWidth;
    const initialCssH = canvas.clientHeight;
    if (initialCssW > 0 && initialCssH > 0) {
      pipeline.setViewportSize(initialCssW, initialCssH);
    }
    webCodecsPipelineRef.current = pipeline;
    if (lastInteractionAtRef.current === 0) {
      lastInteractionAtRef.current = Date.now();
    }
    lastNativeAckSentAtRef.current = 0;
    nativeAckTimerRef.current = setInterval(() => {
      const activePipeline = webCodecsPipelineRef.current;
      const activeClient = clientRef.current;
      if (!activePipeline || !activeClient || !nativeVideoActiveRef.current) return;
      const metrics = activePipeline.getMetrics();
      const now = Date.now();
      const mobileIdle =
        touchBarEnabledRef.current &&
        now - lastInteractionAtRef.current >= 5000 &&
        metrics.renderFps <= 2 &&
        metrics.queueSize === 0;
      if (mobileIdle && lastNativeAckSentAtRef.current > 0 && now - lastNativeAckSentAtRef.current < 2000) {
        return;
      }
      lastNativeAckSentAtRef.current = now;
      const roundedDecodeMs =
        Number.isFinite(metrics.decodeMs) && (metrics.decodeMs > 0 || metrics.lastFrameId > 0)
          ? Math.round(metrics.decodeMs * 10) / 10
          : null;
      latestNativeDecodeMsRef.current = roundedDecodeMs;
      if (decodeTelemetryVisibleRef.current) {
        setNativeDecodeMs((prev) => (prev === roundedDecodeMs ? prev : roundedDecodeMs));
      }
      activeClient.sendNativeVideoAck?.({
        frameId: metrics.lastFrameId,
        renderFps: metrics.renderFps,
        decodeMs: metrics.decodeMs,
        queueSize: metrics.queueSize,
        droppedFrames: metrics.droppedFrames,
        coalescedFrames: metrics.coalescedFrames,
        ...(metrics.rafHz !== undefined ? { rafHz: metrics.rafHz } : {}),
        ...(metrics.maxBurst !== undefined ? { maxBurst: metrics.maxBurst } : {}),
        ...(metrics.rxGapMs !== undefined ? { rxGapMs: metrics.rxGapMs } : {}),
        ...(metrics.rafGapMs !== undefined ? { rafGapMs: metrics.rafGapMs } : {}),
      });
      activeClient.reportNativeRenderStats?.({
        fps: metrics.renderFps,
        width: metrics.width,
        height: metrics.height,
      });
    }, 500);
  }, [syncVideoMetrics, teardownNativePipeline]);

  useEffect(() => {
    if (!nativeVideoActive || webCodecsPipelineRef.current) return;
    const canvas = nativeCanvasRef.current;
    if (!canvas || transferredCanvasesRef.current?.has(canvas)) return;
    startNativePipeline();
    clientRef.current?.requestKeyframe?.();
  }, [nativeCanvasKey, nativeVideoActive, startNativePipeline]);

  const applyZoomPanToDom = useCallback((scale: number, pan: { x: number; y: number }) => {
    const el = zoomLayerRef.current;
    if (!el) return;
    if (scale > 1.01 || pan.x !== 0 || pan.y !== 0) {
      el.style.transform = `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`;
      el.style.willChange = "transform";
    } else {
      el.style.transform = "";
      el.style.willChange = "";
    }
  }, []);

  const updateZoomPan = useCallback(
    (nextScale: number, nextPan: { x: number; y: number }, commitState = true) => {
      const prevScale = zoomScaleRef.current;
      zoomScaleRef.current = nextScale;
      panOffsetRef.current = nextPan;
      applyZoomPanToDom(nextScale, nextPan);
      const crossedZoomBoundary = (prevScale > 1.05) !== (nextScale > 1.05);
      webCodecsPipelineRef.current?.setZoomScale(nextScale, commitState || crossedZoomBoundary);
      if (commitState || crossedZoomBoundary) {
        touchGestureRef.current.zoomPanDirty = false;
        setZoomScale(nextScale);
        setPanOffset(nextPan);
      } else {
        touchGestureRef.current.zoomPanDirty = true;
      }
    },
    [applyZoomPanToDom],
  );

  const attachStreamToVideo = useCallback(
    (stream: MediaStream | null) => {
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) return;
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      if (stream && typeof video.play === "function") {
        void video.play().catch(() => {
          // Autoplay may wait for user gesture when audio is enabled
        });
      }
      syncVideoMetrics();
    },
    [syncVideoMetrics],
  );

  const disconnectSession = useCallback(
    async (notifyServer = true) => {
      teardownNativePipeline();
      nativeVideoActiveRef.current = false;
      setNativeVideoActive(false);
      setNativeVideoInfo(null);
      const active = clientRef.current;
      clientRef.current = null;
      if (active) {
        await active.disconnect({ notifyServer });
      }
      attachStreamToVideo(null);
      setActivePopover(null);
      setPerfHudOpen(false);
      setToolbarCollapsed(false);
      setLatchedModifiers(EMPTY_LATCH);
      setIsTrackpadDragging(false);
      hideTouchRipple();
      stopScrollInertia();
      imeOpenRef.current = false;
      imeComposingRef.current = false;
      setImeOpen(false);
      setImeComposing(false);
      setImeLiveEcho(null);
      setIsFileDragActive(false);
      setFileTransfer(null);
      setPrivacyScreenEnabled(false);
      setRemoteCursorShape("default");
      setFsBrowserOpen(false);
      setFsError(null);
      prePasteInFlightRef.current = false;
      pendingPasteCodeRef.current = null;
      pendingPasteKeyUpRef.current = null;
      updateZoomPan(1, { x: 0, y: 0 });
    },
    [attachStreamToVideo, hideTouchRipple, stopScrollInertia, teardownNativePipeline, updateZoomPan],
  );

  const startConnection = useCallback(
    async (overrideViewOnly?: boolean, overrideDisplayId?: string) => {
      const targetViewOnly = overrideViewOnly !== undefined ? overrideViewOnly : viewOnly;
      const targetDisplayId = overrideDisplayId !== undefined ? overrideDisplayId : activeDisplayId;
      if (overrideViewOnly !== undefined) {
        setViewOnly(overrideViewOnly);
      }

      if (clientRef.current) {
        await clientRef.current.disconnect({ notifyServer: true });
        clientRef.current = null;
      }
      teardownNativePipeline();
      nativeVideoActiveRef.current = false;
      setNativeVideoActive(false);
      setNativeVideoInfo(null);

      setConnectionDetail(null);
      setConnectionState("connecting");
      setActivePopover(null);
      setToolbarCollapsed(false);
      setPrivacyScreenEnabled(false);
      setRemoteCursorShape("default");
      setFsBrowserOpen(false);

      const options: RemoteDesktopClientOptions = {
        deviceId,
        displayId: targetDisplayId,
        quality,
        codecPreference,
        audio: audioEnabled,
        viewOnly: targetViewOnly,
        autoLock: autoLockEnabled,
        clipboardSync: !targetViewOnly && clipboardSyncEnabled,
        callbacks: {
          onStateChange: (nextState, detail) => {
            setConnectionState(nextState);
            if (detail) setConnectionDetail(detail);
          },
          onStream: (stream) => {
            attachStreamToVideo(stream);
          },
          onTelemetry: (snap) => {
            setTelemetry(snap);
          },
          onDisplays: (nextDisplays, nextActiveId) => {
            setDisplays(nextDisplays);
            if (nextActiveId) setActiveDisplayId(nextActiveId);
          },
          onPermissions: (nextPerms) => {
            setPermissions(nextPerms);
          },
          onClipboard: (text) => {
            setPulledClipboard(text);
            lastSyncedClipboardRef.current = text;
            if (!text) {
              showToast("info", copy.clipboardPulledEmpty);
              return;
            }
            if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
              void navigator.clipboard
                .writeText(text)
                .then(() => showToast("info", copy.clipboardPulled))
                .catch(() => showToast("info", copy.clipboardPulled));
            } else {
              showToast("info", copy.clipboardPulled);
            }
          },
          onClipboardImage: (mime, data) => {
            const dataUrl = `data:${mime};base64,${data}`;
            setPulledClipboardImage({ mime, dataUrl, b64: data });
            try {
              const bytes = base64ToUint8Array(data);
              lastSyncedClipboardImageRef.current = computeBytesDigest(bytes, mime);
              if (
                typeof navigator !== "undefined" &&
                typeof navigator.clipboard?.write === "function" &&
                typeof ClipboardItem !== "undefined"
              ) {
                const blob = new Blob([bytes], { type: mime });
                void navigator.clipboard
                  .write([new ClipboardItem({ [mime]: blob })])
                  .catch(() => {
                    // Browser may require explicit gesture for clipboard image write
                  });
              }
            } catch {
              // Ignore decode/clipboard errors while preserving preview
            }
            showToast("info", copy.clipboardImagePulled);
          },
          onPrivacyState: (state) => {
            setPrivacyScreenEnabled(state.enabled);
            if (state.message) {
              showToast(state.supported ? "info" : "warn", state.message);
            } else if (!state.supported) {
              showToast("warn", copy.privacyScreenUnsupported);
            }
          },
          onCursorShape: (shape) => {
            setRemoteCursorShape(shape);
          },
          onNotice: (level, message) => {
            showToast(level, message);
          },
          onNativeVideoState: (state) => {
            if (state.active) {
              nativeVideoActiveRef.current = true;
              setNativeVideoActive(true);
              setNativeVideoInfo({
                ...(state.codec ? { codec: state.codec } : {}),
                ...(state.encoder ? { encoder: state.encoder } : {}),
                ...(typeof state.cursorEmbedded === "boolean"
                  ? { cursorEmbedded: state.cursorEmbedded }
                  : {}),
              });
              if (!webCodecsPipelineRef.current) {
                startNativePipeline();
              }
              syncVideoMetrics();
            } else {
              teardownNativePipeline();
              nativeVideoActiveRef.current = false;
              setNativeVideoActive(false);
              setNativeVideoInfo(null);
              syncVideoMetrics();
            }
          },
          onNativeVideoFrame: (frame: RemoteDesktopEncodedVideoFrame) => {
            webCodecsPipelineRef.current?.feedFrame(frame);
          },
          onEnded: (reason) => {
            teardownNativePipeline();
            nativeVideoActiveRef.current = false;
            setNativeVideoActive(false);
            setNativeVideoInfo(null);
            setConnectionDetail(reason || copy.endedByHost);
            setPrivacyScreenEnabled(false);
            setRemoteCursorShape("default");
            setFsBrowserOpen(false);
            attachStreamToVideo(null);
          },
        },
      };

      const client = clientFactory ? clientFactory(options) : new RemoteDesktopClient(options);
      clientRef.current = client;
      recordRecentRemoteDevice(deviceId);

      try {
        await client.connect();
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        let msg = rawMsg;
        const jsonMatch = /^API\s+\d+:\s*(\{[\s\S]*\})$/.exec(rawMsg.trim());
        if (jsonMatch?.[1]) {
          try {
            const parsed = JSON.parse(jsonMatch[1]) as { detail?: unknown; error?: unknown; message?: unknown };
            const extracted = parsed.detail ?? parsed.error ?? parsed.message;
            if (typeof extracted === "string" && extracted.trim()) {
              msg = extracted.trim();
            }
          } catch {
            // Keep rawMsg if not valid JSON
          }
        }
        setConnectionDetail(msg);
        setConnectionState("failed");
      }
    },
    [
      activeDisplayId,
      attachStreamToVideo,
      audioEnabled,
      autoLockEnabled,
      clientFactory,
      clipboardSyncEnabled,
      codecPreference,
      copy.clipboardImagePulled,
      copy.clipboardPulled,
      copy.clipboardPulledEmpty,
      copy.endedByHost,
      copy.privacyScreenUnsupported,
      deviceId,
      quality,
      showToast,
      startNativePipeline,
      syncVideoMetrics,
      teardownNativePipeline,
      viewOnly,
    ],
  );

  const startConnectionRef = useRef(startConnection);
  const statusLoadErrorTextRef = useRef(copy.statusLoadError);
  const hasClientFactoryRef = useRef(Boolean(clientFactory));

  useEffect(() => {
    startConnectionRef.current = startConnection;
    statusLoadErrorTextRef.current = copy.statusLoadError;
    hasClientFactoryRef.current = Boolean(clientFactory);
  }, [clientFactory, copy.statusLoadError, startConnection]);

  // Fetch device remote desktop capability & permission status
  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    autoConnectStartedRef.current = false;

    void getRemoteDesktopDeviceStatus(deviceId, { signal: controller.signal })
      .then((status) => {
        if (!alive) return;
        setDeviceStatus(status);
        setStatusError(null);
        setStatusLoading(false);
        if (status.platform) setPlatform(status.platform);
        let primaryDisplayId: string | undefined;
        if (Array.isArray(status.displays) && status.displays.length > 0) {
          setDisplays(status.displays);
          const rememberedDisplayId = readStoredDisplayForDevice(deviceId);
          const remembered = rememberedDisplayId
            ? status.displays.find((d) => d.id === rememberedDisplayId)
            : undefined;
          const primary = remembered ?? status.displays.find((d) => d.primary) ?? status.displays[0];
          if (primary) {
            primaryDisplayId = primary.id;
            setActiveDisplayId(primary.id);
          }
        }
        if (status.permissions) {
          setPermissions(status.permissions);
        }

        const mac = isMacPlatform(status.platform, status.device_name || initialDeviceName);
        const screenBlocked = Boolean(mac && status.permissions && status.permissions.screenRecording !== "granted");
        const accessBlocked = Boolean(
          mac &&
            status.permissions &&
            status.permissions.screenRecording === "granted" &&
            !status.permissions.accessibility &&
            !initialViewOnly,
        );

        if (
          autoConnect &&
          status.online &&
          status.supported &&
          !screenBlocked &&
          !accessBlocked &&
          !autoConnectStartedRef.current &&
          (hasClientFactoryRef.current || typeof RTCPeerConnection !== "undefined")
        ) {
          autoConnectStartedRef.current = true;
          void startConnectionRef.current(initialViewOnly, primaryDisplayId);
        }
      })
      .catch((err) => {
        if (!alive || controller.signal.aborted) return;
        setStatusError(err instanceof Error ? err.message : statusLoadErrorTextRef.current);
        setStatusLoading(false);
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [autoConnect, deviceId, initialDeviceName, initialViewOnly, statusRefreshTick]);

  // Ensure clean session & WebCodecs pipeline teardown on unmount
  useEffect(() => {
    return () => {
      teardownNativePipeline(false);
      nativeVideoActiveRef.current = false;
      const active = clientRef.current;
      clientRef.current = null;
      if (active) {
        void active.disconnect({ notifyServer: true });
      }
    };
  }, [teardownNativePipeline]);

  // Sync video element muted state
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = !audioEnabled;
    }
  }, [audioEnabled]);

  // Push auto-clipboard sync state to host whenever connected in control mode
  useEffect(() => {
    if (connectionState !== "connected") return;
    const enabled = !viewOnly && clipboardSyncEnabled;
    clientRef.current?.setClipboardSync?.(enabled);
  }, [clipboardSyncEnabled, connectionState, viewOnly]);

  // Read & push local clipboard (images via clipboard.read() first, else text via clipboard.readText())
  const readAndPushLocalClipboard = useCallback(async (): Promise<boolean> => {
    if (viewOnly || !clipboardSyncEnabled || connectionState !== "connected") return false;
    const client = clientRef.current;
    if (!client) return false;
    if (typeof navigator === "undefined" || !navigator.clipboard) return false;

    if (
      typeof navigator.clipboard.read === "function" &&
      typeof client.syncClipboardImageToHost === "function"
    ) {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageMime = item.types?.find(
            (t) => t === "image/png" || t === "image/jpeg" || t === "image/webp",
          );
          if (imageMime) {
            const blob = await item.getType(imageMime);
            if (blob && blob.size > 0) {
              const digest = await computeBlobDigest(blob, imageMime);
              if (digest && digest === lastSyncedClipboardImageRef.current) {
                return true;
              }
              const pushed = await client.syncClipboardImageToHost(blob);
              if (pushed && digest) {
                lastSyncedClipboardImageRef.current = digest;
              }
              if (pushed) return true;
            }
          }
        }
      } catch {
        // Fall back to readText() when clipboard.read() is unsupported or denied
      }
    }

    if (typeof navigator.clipboard.readText === "function") {
      try {
        const text = await navigator.clipboard.readText();
        if (text && text !== lastSyncedClipboardRef.current) {
          const pushed = await client.syncClipboardToHost(text);
          if (pushed) {
            lastSyncedClipboardRef.current = text;
            return true;
          }
        }
      } catch {
        // Browser may require explicit user gesture for clipboard read
      }
    }
    return false;
  }, [clipboardSyncEnabled, connectionState, viewOnly]);

  const syncLocalClipboardWithTimeout = useCallback(
    async (timeoutMs = 140): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const delay = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      try {
        await Promise.race([
          readAndPushLocalClipboard().then(() => undefined),
          delay,
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    },
    [readAndPushLocalClipboard],
  );

  // Silently push local clipboard to host on window focus when auto-clipboard sync is ON
  const syncLocalClipboardSilently = useCallback(() => {
    void readAndPushLocalClipboard().catch(() => {
      // Ignore transient clipboard push errors
    });
  }, [readAndPushLocalClipboard]);

  useEffect(() => {
    if (typeof window === "undefined" || connectionState !== "connected" || viewOnly || !clipboardSyncEnabled) {
      return;
    }
    const onFocus = () => {
      syncLocalClipboardSilently();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [clipboardSyncEnabled, connectionState, syncLocalClipboardSilently, viewOnly]);

  // Fullscreen listener + Chromium Keyboard Lock cleanup on exit
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onFsChange = () => {
      const vdoc = document as VendorDocument;
      const active = Boolean(
        document.fullscreenElement || vdoc.webkitFullscreenElement || vdoc.mozFullScreenElement,
      );
      setIsFullscreen(active);
      if (!active && typeof navigator !== "undefined") {
        try {
          (navigator as NavigatorWithKeyboardLock).keyboard?.unlock?.();
        } catch {
          // Keyboard unlock unsupported
        }
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
    };
  }, []);

  // Auto-collapse top toolbar after 4s of inactivity while connected
  useEffect(() => {
    if (connectionState !== "connected" || toolbarHovered || activePopover !== null) {
      return;
    }
    const timer = setTimeout(() => {
      setToolbarCollapsed(true);
    }, 4000);
    return () => clearTimeout(timer);
  }, [activePopover, connectionState, toolbarCollapsed, toolbarHovered]);

  useEffect(() => {
    touchBarEnabledRef.current = touchBarEnabled;
  }, [touchBarEnabled]);

  useEffect(() => {
    const visible = perfHudOpen || activePopover === "quality";
    decodeTelemetryVisibleRef.current = visible;
    if (visible) {
      const latest = latestNativeDecodeMsRef.current;
      setNativeDecodeMs((prev) => (prev === latest ? prev : latest));
    }
  }, [activePopover, perfHudOpen]);

  useEffect(() => {
    if (lastInteractionAtRef.current === 0) {
      lastInteractionAtRef.current = Date.now();
    }
  }, []);

  // Sync background PiP low-power throttling & release held keys cleanly on mode transitions
  useEffect(() => {
    const wasBg = prevBackgroundModeRef.current;
    prevBackgroundModeRef.current = backgroundMode;
    const isLive = connectionState === "connected" || connectionState === "reconnecting";

    if (backgroundMode && !wasBg) {
      clientRef.current?.releaseAllKeys();
    }

    if (backgroundMode && isLive) {
      if (preBackgroundCustomFpsRef.current === undefined) {
        preBackgroundCustomFpsRef.current = customMaxFpsRef.current;
        clientRef.current?.setBackgroundThrottle?.(true);
        clientRef.current?.setCustomFps?.(10);
      }
      return;
    }

    if (!backgroundMode) {
      if (preBackgroundCustomFpsRef.current !== undefined) {
        const restoreFps = preBackgroundCustomFpsRef.current;
        preBackgroundCustomFpsRef.current = undefined;
        if (isLive) {
          clientRef.current?.setBackgroundThrottle?.(false);
        }
        clientRef.current?.setCustomFps?.(restoreFps ?? null);
      } else if (wasBg && isLive) {
        clientRef.current?.setBackgroundThrottle?.(false);
      }
      if (wasBg) {
        syncVideoMetrics();
      }
      return;
    }

    if (!isLive && preBackgroundCustomFpsRef.current !== undefined) {
      const restoreFps = preBackgroundCustomFpsRef.current;
      preBackgroundCustomFpsRef.current = undefined;
      clientRef.current?.setCustomFps?.(restoreFps ?? null);
    }
  }, [backgroundMode, connectionState, syncVideoMetrics]);

  // Clamp dragged PiP coordinates purely from viewport size (zero cascading setState renders)
  const effectivePipPos = useMemo(() => {
    if (!backgroundMode || !pipPos) return null;
    const pipW = pipCollapsed ? 228 : isCompactTopBar ? 236 : pipLarge ? 480 : 320;
    const pipH = pipCollapsed ? 40 : isCompactTopBar ? 162 : pipLarge ? 310 : 212;
    const maxX = Math.max(8, viewportSize.width - pipW - 8);
    const maxY = Math.max(8, viewportSize.height - pipH - 8);
    return {
      x: Math.max(8, Math.min(maxX, pipPos.x)),
      y: Math.max(8, Math.min(maxY, pipPos.y)),
    };
  }, [backgroundMode, isCompactTopBar, pipCollapsed, pipLarge, pipPos, viewportSize.height, viewportSize.width]);

  const captureCurrentScreenBlob = useCallback(async (): Promise<Blob | null> => {
    if (nativeVideoActiveRef.current && webCodecsPipelineRef.current) {
      const nativeBlob = await webCodecsPipelineRef.current.captureSnapshotBlob({
        mime: "image/png",
        timeoutMs: 450,
      });
      if (nativeBlob) return nativeBlob;
    }
    const video = videoRef.current;
    if (video && video.videoWidth > 0 && video.videoHeight > 0 && typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        try {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const videoBlob = await new Promise<Blob | null>((resolve) => {
            if (typeof canvas.toBlob === "function") {
              canvas.toBlob((b) => resolve(b), "image/png");
            } else {
              resolve(null);
            }
          });
          if (videoBlob) return videoBlob;
        } catch {
          // Ignore tainted/unready frame errors
        }
      }
    }
    const nativeCanvas = nativeCanvasRef.current;
    if (nativeCanvas && nativeCanvas.width > 0 && nativeCanvas.height > 0 && typeof nativeCanvas.toBlob === "function") {
      return await new Promise<Blob | null>((resolve) => {
        try {
          nativeCanvas.toBlob((b) => resolve(b), "image/png");
        } catch {
          resolve(null);
        }
      });
    }
    return null;
  }, []);

  const buildScreenshotFilename = useCallback(() => {
    const safeName = displayName.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-").replace(/^-+|-+$/g, "") || "remote";
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `memento-${safeName}-${stamp}.png`;
  }, [displayName]);

  const handleSaveScreenshot = useCallback(async () => {
    setActivePopover(null);
    const blob = await captureCurrentScreenBlob();
    if (!blob) {
      showToast("warn", copy.screenshotFailedToast);
      return;
    }
    const filename = buildScreenshotFilename();
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function" && typeof document !== "undefined") {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    }
    showToast("info", copy.screenshotSavedToast);
  }, [buildScreenshotFilename, captureCurrentScreenBlob, copy.screenshotFailedToast, copy.screenshotSavedToast, showToast]);

  const handleAskAiWithScreenshot = useCallback(async () => {
    setActivePopover(null);
    const blob = await captureCurrentScreenBlob();
    if (!blob) {
      showToast("warn", copy.screenshotFailedToast);
      return;
    }
    const filename = buildScreenshotFilename();
    const file =
      typeof File !== "undefined"
        ? new File([blob], filename, { type: blob.type || "image/png" })
        : (Object.assign(blob, { name: filename, lastModified: Date.now() }) as unknown as File);
    const promptText = copy.askAiPromptTemplate.replace("{device}", displayName);
    sendRemoteScreenshotToAskAi(file, promptText);
    showToast("info", copy.askAiSentToast);
    if (!backgroundMode) {
      setFsBrowserOpen(false);
      setToolbarCollapsed(false);
      setPipCollapsed(isTouchDevice);
      if (onMinimizeToBackground) {
        onMinimizeToBackground("/ask");
      } else if (typeof window !== "undefined") {
        if (typeof window.__memento_navigate === "function") {
          window.__memento_navigate("/ask");
        } else {
          window.location.assign(new URL("/ask", window.location.origin).toString());
        }
      }
    } else if (typeof window !== "undefined" && !window.location.pathname.startsWith("/ask")) {
      if (onMinimizeToBackground) {
        onMinimizeToBackground("/ask");
      } else if (typeof window.__memento_navigate === "function") {
        window.__memento_navigate("/ask");
      }
    }
  }, [
    backgroundMode,
    buildScreenshotFilename,
    captureCurrentScreenBlob,
    copy.askAiPromptTemplate,
    copy.askAiSentToast,
    copy.screenshotFailedToast,
    displayName,
    isTouchDevice,
    onMinimizeToBackground,
    showToast,
  ]);

  const handleSelectSharpness = useCallback((next: SharpnessPreset) => {
    sharpnessPresetRef.current = next;
    setSharpnessPreset(next);
    writeStoredSharpnessPreset(next);
    webCodecsPipelineRef.current?.setSharpness(sharpnessPresetToLevel(next));
  }, []);

  const handlePipDragStart = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest("button")) return;
      const box = rootRef.current?.getBoundingClientRect();
      if (!box) return;
      pipDragRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        originX: box.left,
        originY: box.top,
        moved: false,
      };
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture errors in synthetic events
      }
    },
    [],
  );

  const handlePipDragMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = pipDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.startClientX;
      const dy = e.clientY - drag.startClientY;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      const box = rootRef.current?.getBoundingClientRect();
      const w = box?.width || (pipCollapsed ? 228 : 320);
      const h = box?.height || (pipCollapsed ? 40 : 212);
      const maxX = Math.max(8, window.innerWidth - w - 8);
      const maxY = Math.max(8, window.innerHeight - h - 8);
      setPipPos({
        x: Math.max(8, Math.min(maxX, Math.round(drag.originX + dx))),
        y: Math.max(8, Math.min(maxY, Math.round(drag.originY + dy))),
      });
    },
    [pipCollapsed],
  );

  const handlePipDragEnd = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = pipDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    pipDragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore release errors
    }
  }, []);

  // Non-passive wheel listener on video stage for reliable remote scrolling (including horizontal scroll)
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || connectionState !== "connected" || backgroundMode) return;

    const handleWheel = (e: WheelEvent) => {
      if (viewOnly) return;
      const media = getActiveMediaElement();
      const client = clientRef.current;
      if (!media || !client) return;

      const rect = media.getBoundingClientRect();
      const intrinsic = getMediaIntrinsicSize(media);
      const vw = intrinsic.width || telemetry.width || (virtualLandscape ? rect.height : rect.width);
      const vh = intrinsic.height || telemetry.height || (virtualLandscape ? rect.width : rect.height);
      const mapped = mapPointerToVideoNormalizedRotated(
        e.clientX,
        e.clientY,
        rect,
        vw,
        vh,
        fitMode,
        virtualLandscape,
      );
      if (!mapped.inside) return;

      e.preventDefault();
      // Normalize WheelEvent.deltaMode (0=pixel, 1=line -> 40px, 2=page -> 360px) so cross-OS scrolling is consistent
      const modeMultiplier = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 360 : 1;
      const clampDelta = (v: number) => Math.max(-2400, Math.min(2400, Math.round(v * modeMultiplier)));
      const normDx = clampDelta(e.deltaX);
      const normDy = clampDelta(e.deltaY);
      if (normDx === 0 && normDy === 0) return;
      client.sendInput({
        type: "mouse_wheel",
        x: mapped.x,
        y: mapped.y,
        deltaX: normDx,
        deltaY: normDy,
        displayId: activeDisplayId,
      });
    };

    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [
    activeDisplayId,
    backgroundMode,
    connectionState,
    fitMode,
    getActiveMediaElement,
    getMediaIntrinsicSize,
    telemetry.height,
    telemetry.width,
    viewOnly,
    virtualLandscape,
  ]);

  // Prevent iOS Safari / WKWebView native viewport pinch-zoom gestures from hijacking 1x-4x canvas pinch
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || connectionState !== "connected" || backgroundMode) return;

    const blockBrowserGesture = (e: Event) => {
      e.preventDefault();
    };
    stage.addEventListener("gesturestart", blockBrowserGesture, { passive: false });
    stage.addEventListener("gesturechange", blockBrowserGesture, { passive: false });
    stage.addEventListener("gestureend", blockBrowserGesture, { passive: false });
    return () => {
      stage.removeEventListener("gesturestart", blockBrowserGesture);
      stage.removeEventListener("gesturechange", blockBrowserGesture);
      stage.removeEventListener("gestureend", blockBrowserGesture);
    };
  }, [backgroundMode, connectionState]);

  const handleCycleDisplay = useCallback(() => {
    if (displays.length < 2) return;
    const curIdx = displays.findIndex((d) => d.id === activeDisplayId);
    const nextIdx = curIdx >= 0 ? (curIdx + 1) % displays.length : 0;
    const nextDisplay = displays[nextIdx];
    if (!nextDisplay) return;
    setActiveDisplayId(nextDisplay.id);
    writeStoredDisplayForDevice(deviceId, nextDisplay.id);
    clientRef.current?.switchDisplay(nextDisplay.id);
    showToast(
      "info",
      `${copy.switchedDisplayToast} ${nextIdx + 1}/${displays.length}${nextDisplay.label ? ` · ${nextDisplay.label}` : ""}`,
    );
  }, [activeDisplayId, copy.switchedDisplayToast, deviceId, displays, showToast]);

  // Keyboard pass-through with smart Cross-OS Cmd/Ctrl swap & zero-race pre-paste clipboard sync
  useEffect(() => {
    if (connectionState !== "connected" || viewOnly || backgroundMode) return;

    const isRemoteKeyTarget = () => {
      if (imeOpen || fsBrowserOpen) return false;
      const active = document.activeElement;
      if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return false;
      return Boolean(document.fullscreenElement) || immersiveFullscreen || active === stageRef.current;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isRemoteKeyTarget()) return;
      lastInteractionAtRef.current = Date.now();
      // Non-conflicting desktop local hotkeys (Ctrl+Alt+Shift + B/A/D/P) for hands-on-keyboard control
      if (e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey && !e.repeat) {
        if (e.code === "KeyB" && onMinimizeToBackground) {
          e.preventDefault();
          e.stopPropagation();
          setActivePopover(null);
          setFsBrowserOpen(false);
          setToolbarCollapsed(false);
          setPipCollapsed(isTouchDevice);
          onMinimizeToBackground();
          return;
        }
        if (e.code === "KeyA") {
          e.preventDefault();
          e.stopPropagation();
          void handleAskAiWithScreenshot();
          return;
        }
        if (e.code === "KeyD" && displays.length > 1) {
          e.preventDefault();
          e.stopPropagation();
          handleCycleDisplay();
          return;
        }
        if (e.code === "KeyP") {
          e.preventDefault();
          e.stopPropagation();
          setPerfHudOpen((v) => !v);
          return;
        }
      }
      const client = clientRef.current;
      if (!client) return;
      if (shouldInterceptRemoteKey(e)) {
        e.preventDefault();
      }
      const remapped = remapCrossOsKeyModifiers(
        e.code || e.key,
        e.key,
        {
          shift: e.shiftKey,
          ctrl: e.ctrlKey,
          alt: e.altKey,
          meta: e.metaKey,
        },
        swapCmdCtrl,
      );

      // Zero-race pre-paste: await fresh text/image clipboard push (<=140ms) BEFORE sending KeyV
      const isPasteCombo =
        clipboardSyncEnabled &&
        !viewOnly &&
        Boolean(remapped.modifiers?.meta || remapped.modifiers?.ctrl) &&
        !remapped.modifiers?.alt &&
        (remapped.key.toLowerCase() === "v" || remapped.code === "KeyV");

      if (isPasteCombo && !e.repeat) {
        e.preventDefault();
        if (prePasteInFlightRef.current) return;
        prePasteInFlightRef.current = true;
        pendingPasteCodeRef.current = remapped.code;
        pendingPasteKeyUpRef.current = null;
        const activeClient = client;
        const pasteCode = remapped.code;
        const pasteKey = remapped.key;
        const pasteModifiers = remapped.modifiers;

        void syncLocalClipboardWithTimeout(140)
          .catch(() => undefined)
          .finally(() => {
            const queuedUp = pendingPasteKeyUpRef.current;
            pendingPasteKeyUpRef.current = null;
            pendingPasteCodeRef.current = null;
            prePasteInFlightRef.current = false;
            if (clientRef.current !== activeClient) return;
            activeClient.sendInput({
              type: "key_down",
              code: pasteCode,
              key: pasteKey,
              modifiers: pasteModifiers,
            });
            if (queuedUp) {
              activeClient.sendInput({
                type: "key_up",
                code: queuedUp.code,
                key: queuedUp.key,
                modifiers: queuedUp.modifiers,
              });
            }
          });
        return;
      }

      if (isPasteCombo && e.repeat && prePasteInFlightRef.current) {
        e.preventDefault();
        return;
      }

      client.sendInput({
        type: "key_down",
        code: remapped.code,
        key: remapped.key,
        modifiers: remapped.modifiers,
      });
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (!isRemoteKeyTarget()) return;
      lastInteractionAtRef.current = Date.now();
      const client = clientRef.current;
      if (!client) return;
      if (shouldInterceptRemoteKey(e)) {
        e.preventDefault();
      }
      const remapped = remapCrossOsKeyModifiers(
        e.code || e.key,
        e.key,
        {
          shift: e.shiftKey,
          ctrl: e.ctrlKey,
          alt: e.altKey,
          meta: e.metaKey,
        },
        swapCmdCtrl,
      );

      // Queue matching key_up if user released V during <=140ms pre-paste sync so keys never stick
      if (
        prePasteInFlightRef.current &&
        (remapped.code === pendingPasteCodeRef.current || remapped.key.toLowerCase() === "v")
      ) {
        pendingPasteKeyUpRef.current = {
          code: remapped.code,
          key: remapped.key,
          modifiers: remapped.modifiers,
        };
        return;
      }

      client.sendInput({
        type: "key_up",
        code: remapped.code,
        key: remapped.key,
        modifiers: remapped.modifiers,
      });
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [
    backgroundMode,
    clipboardSyncEnabled,
    connectionState,
    displays.length,
    fsBrowserOpen,
    handleAskAiWithScreenshot,
    handleCycleDisplay,
    imeOpen,
    immersiveFullscreen,
    isTouchDevice,
    onMinimizeToBackground,
    swapCmdCtrl,
    syncLocalClipboardWithTimeout,
    viewOnly,
  ]);

  const cachedMediaRectRef = useRef<{ el: HTMLElement | null; rect: DOMRect | null; updatedAt: number }>({
    el: null,
    rect: null,
    updatedAt: 0,
  });

  const invalidateMediaRectCache = useCallback(() => {
    cachedMediaRectRef.current.rect = null;
    cachedMediaRectRef.current.updatedAt = 0;
  }, []);

  useEffect(() => {
    invalidateMediaRectCache();
  }, [fitMode, invalidateMediaRectCache, nativeVideoActive, panOffset.x, panOffset.y, viewportSize.height, viewportSize.width, virtualLandscape, zoomScale]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("resize", invalidateMediaRectCache, { passive: true });
    window.addEventListener("scroll", invalidateMediaRectCache, { passive: true, capture: true });
    const stageEl = stageRef.current;
    let ro: ResizeObserver | null = null;
    if (stageEl && typeof ResizeObserver === "function") {
      ro = new ResizeObserver(invalidateMediaRectCache);
      ro.observe(stageEl);
    }
    return () => {
      window.removeEventListener("resize", invalidateMediaRectCache);
      window.removeEventListener("scroll", invalidateMediaRectCache, true);
      ro?.disconnect();
    };
  }, [invalidateMediaRectCache]);

  const mapClientPoint = useCallback(
    (clientX: number, clientY: number) => {
      const media = getActiveMediaElement();
      if (!media) return { x: 0.5, y: 0.5, inside: false };
      const now = Date.now();
      const cache = cachedMediaRectRef.current;
      let rect = cache.el === media && cache.rect && now - cache.updatedAt < 400 ? cache.rect : null;
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        rect = media.getBoundingClientRect();
        cache.el = media;
        cache.rect = rect;
        cache.updatedAt = now;
      }
      const intrinsic = getMediaIntrinsicSize(media);
      const vw = intrinsic.width || telemetry.width || (virtualLandscape ? rect.height : rect.width);
      const vh = intrinsic.height || telemetry.height || (virtualLandscape ? rect.width : rect.height);
      return mapPointerToVideoNormalizedRotated(
        clientX,
        clientY,
        rect,
        vw,
        vh,
        fitMode,
        virtualLandscape,
      );
    },
    [fitMode, getActiveMediaElement, getMediaIntrinsicSize, telemetry.height, telemetry.width, virtualLandscape],
  );

  // Helper to get stage-local dimensions and project cursor norm to stage-relative [0..1] for auto-follow pan
  const applyAutoFollowForCursor = useCallback(
    (cursorNorm: { x: number; y: number }, scale: number, basePan: { x: number; y: number }) => {
      if (scale <= 1.05) return;
      const media = getActiveMediaElement();
      const stage = stageRef.current;
      const stageW = Math.max(240, media?.clientWidth || stage?.clientWidth || 360);
      const stageH = Math.max(180, media?.clientHeight || stage?.clientHeight || 640);
      const intrinsic = getMediaIntrinsicSize(media);
      const vw = intrinsic.width || telemetry.width || stageW;
      const vh = intrinsic.height || telemetry.height || stageH;
      const pct = mapVideoNormalizedToElementPercent(
        cursorNorm.x,
        cursorNorm.y,
        { left: 0, top: 0, width: stageW, height: stageH },
        vw,
        vh,
        fitMode,
      );
      const nextPan = computeAutoFollowPan(
        { x: pct.leftPct / 100, y: pct.topPct / 100 },
        scale,
        basePan,
        { width: stageW, height: stageH },
      );
      if (nextPan.x !== basePan.x || nextPan.y !== basePan.y || scale !== zoomScaleRef.current) {
        updateZoomPan(scale, nextPan, false);
      }
    },
    [fitMode, getActiveMediaElement, getMediaIntrinsicSize, telemetry.height, telemetry.width, updateZoomPan],
  );

  const syncDragRingPosition = useCallback(
    (x: number, y: number) => {
      const ring = dragRingRef.current;
      if (!ring) return;
      const media = getActiveMediaElement();
      const intrinsic = getMediaIntrinsicSize(media);
      const boxW =
        media?.clientWidth ||
        videoMetrics.width ||
        (virtualLandscape ? viewportSize.height : viewportSize.width) ||
        1920;
      const boxH =
        media?.clientHeight ||
        videoMetrics.height ||
        (virtualLandscape ? viewportSize.width : viewportSize.height) ||
        1080;
      const vw = intrinsic.width || videoMetrics.videoWidth || telemetry.width || boxW;
      const vh = intrinsic.height || videoMetrics.videoHeight || telemetry.height || boxH;
      const pct = mapVideoNormalizedToElementPercent(
        x,
        y,
        { left: 0, top: 0, width: boxW, height: boxH },
        vw,
        vh,
        fitMode,
      );
      ring.style.left = `${pct.leftPct.toFixed(3)}%`;
      ring.style.top = `${pct.topPct.toFixed(3)}%`;
    },
    [
      fitMode,
      getActiveMediaElement,
      getMediaIntrinsicSize,
      telemetry.height,
      telemetry.width,
      videoMetrics.height,
      videoMetrics.videoHeight,
      videoMetrics.videoWidth,
      videoMetrics.width,
      viewportSize.height,
      viewportSize.width,
      virtualLandscape,
    ],
  );

  // Desktop mouse / pen pointer handlers
  const handleStagePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      lastInteractionAtRef.current = Date.now();
      if (e.pointerType === "touch") return;
      setActivePopover(null);
      stageRef.current?.focus({ preventScroll: true });
      if (viewOnly || connectionState !== "connected") return;
      const mapped = mapClientPoint(e.clientX, e.clientY);
      if (!mapped.inside) return;

      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointer events in tests may not support capture
      }
      virtualCursorRef.current = { x: mapped.x, y: mapped.y };
      clientRef.current?.sendInput({
        type: "mouse_down",
        x: mapped.x,
        y: mapped.y,
        button: mouseButtonFromNumber(e.button),
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  const handleStagePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      lastInteractionAtRef.current = Date.now();
      if (e.pointerType === "touch") return;
      if (viewOnly || connectionState !== "connected") return;
      const mapped = mapClientPoint(e.clientX, e.clientY);
      // During an active mouse drag (buttons held with pointer capture), keep streaming clamped [0..1]
      // coordinates even when the pointer crosses the video border so dragging windows to screen edges never stalls.
      const isDragging = (e.buttons ?? 0) !== 0;
      if (!mapped.inside && !isDragging) return;

      virtualCursorRef.current = { x: mapped.x, y: mapped.y };
      clientRef.current?.sendInput({
        type: "mouse_move",
        x: mapped.x,
        y: mapped.y,
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  const handleStagePointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      lastInteractionAtRef.current = Date.now();
      if (e.pointerType === "touch") return;
      if (viewOnly || connectionState !== "connected") return;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore pointer capture release errors
      }
      const mapped = mapClientPoint(e.clientX, e.clientY);
      const target = mapped.inside ? mapped : virtualCursorRef.current;
      clientRef.current?.sendInput({
        type: "mouse_up",
        x: target.x,
        y: target.y,
        button: mouseButtonFromNumber(e.button),
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  const handleStageDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (viewOnly || connectionState !== "connected") return;
      // Ignore browser-synthesized dblclick fired right after a mobile touch double-tap
      if (Date.now() - touchGestureRef.current.lastTouchEndAt < 650) return;
      const mapped = mapClientPoint(e.clientX, e.clientY);
      if (!mapped.inside) return;
      e.preventDefault();
      clientRef.current?.sendInput({
        type: "mouse_dblclick",
        x: mapped.x,
        y: mapped.y,
        button: "left",
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  // Mobile touch gesture recognizer (virtual trackpad + direct tap + 1x-4x pinch zoom + auto-follow pan + 2-finger pan/scroll/right-click)
  const clearLongPressTimer = useCallback(() => {
    const g = touchGestureRef.current;
    if (g.longPressTimer !== null) {
      clearTimeout(g.longPressTimer);
      g.longPressTimer = null;
    }
  }, []);

  const handleStageTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      lastInteractionAtRef.current = Date.now();
      setActivePopover(null);
      stopScrollInertia();
      if (connectionState !== "connected") return;
      const g = touchGestureRef.current;
      clearLongPressTimer();

      if (e.touches.length === 1) {
        const t0 = e.touches[0]!;
        g.mode = "single";
        g.startX = t0.clientX;
        g.startY = t0.clientY;
        g.lastX = t0.clientX;
        g.lastY = t0.clientY;
        g.startTime = Date.now();
        g.moved = false;
        g.dragging = false;
        g.longPressTriggered = false;
        g.startInside = false;
        g.scrollAccumX = 0;
        g.scrollAccumY = 0;
        g.scrollVelX = 0;
        g.scrollVelY = 0;
        g.lastScrollAt = 0;

        if (!viewOnly && touchInputMode === "trackpad") {
          g.longPressTimer = setTimeout(() => {
            g.longPressTimer = null;
            if (g.mode === "single" && !g.moved) {
              g.dragging = true;
              const cur = virtualCursorRef.current;
              setVirtualCursor({ x: cur.x, y: cur.y });
              setIsTrackpadDragging(true);
              triggerHaptic("medium");
              clientRef.current?.sendInput({
                type: "mouse_down",
                x: cur.x,
                y: cur.y,
                button: "left",
                displayId: activeDisplayId,
              });
            }
          }, 380);
        } else if (!viewOnly && touchInputMode === "direct") {
          const mapped = mapClientPoint(t0.clientX, t0.clientY);
          g.startNormX = mapped.x;
          g.startNormY = mapped.y;
          g.startInside = mapped.inside;
          if (mapped.inside) {
            virtualCursorRef.current = { x: mapped.x, y: mapped.y };
            clientRef.current?.sendInput({
              type: "mouse_move",
              x: mapped.x,
              y: mapped.y,
              displayId: activeDisplayId,
            });
            g.longPressTimer = setTimeout(() => {
              g.longPressTimer = null;
              if (g.mode === "single" && !g.moved && g.startInside) {
                g.longPressTriggered = true;
                triggerHaptic("medium");
                showTouchRipple(g.startNormX, g.startNormY, "right");
                clientRef.current?.sendInput({
                  type: "mouse_down",
                  x: g.startNormX,
                  y: g.startNormY,
                  button: "right",
                  displayId: activeDisplayId,
                });
                clientRef.current?.sendInput({
                  type: "mouse_up",
                  x: g.startNormX,
                  y: g.startNormY,
                  button: "right",
                  displayId: activeDisplayId,
                });
              }
            }, 420);
          }
        }
      } else if (e.touches.length >= 2) {
        const t0 = e.touches[0]!;
        const t1 = e.touches[1]!;
        if (g.dragging) {
          const cur = virtualCursorRef.current;
          clientRef.current?.sendInput({
            type: "mouse_up",
            x: cur.x,
            y: cur.y,
            button: "left",
            displayId: activeDisplayId,
          });
          g.dragging = false;
          setIsTrackpadDragging(false);
        }
        g.mode = "pinch";
        g.longPressTriggered = false;
        g.pinchStartDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        g.pinchStartScale = zoomScaleRef.current;
        const startMidX = (t0.clientX + t1.clientX) / 2;
        const startMidY = (t0.clientY + t1.clientY) / 2;
        g.pinchStartMidX = startMidX;
        g.pinchStartMidY = startMidY;
        g.pinchLastMidX = startMidX;
        g.pinchLastMidY = startMidY;
        g.twoFingerMoved = false;
        g.twoFingerIsZoom = false;
        g.twoFingerIntent = "pending";
        g.scrollAccumX = 0;
        g.scrollAccumY = 0;
        g.scrollVelX = 0;
        g.scrollVelY = 0;
        g.lastScrollAt = 0;
        g.twoFingerStartTime = Date.now();
      }
    },
    [
      activeDisplayId,
      clearLongPressTimer,
      connectionState,
      mapClientPoint,
      showTouchRipple,
      stopScrollInertia,
      touchInputMode,
      viewOnly,
    ],
  );

  const handleStageTouchMove = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      lastInteractionAtRef.current = Date.now();
      if (connectionState !== "connected") return;
      const g = touchGestureRef.current;
      const media = getActiveMediaElement();
      const intrinsic = getMediaIntrinsicSize(media);
      const stageW = Math.max(240, media?.clientWidth || stageRef.current?.clientWidth || 360);
      const stageH = Math.max(180, media?.clientHeight || stageRef.current?.clientHeight || 240);

      if (g.mode === "single" && e.touches.length === 1) {
        if (g.longPressTriggered) return;
        const t0 = e.touches[0]!;
        const rawDx = t0.clientX - g.lastX;
        const rawDy = t0.clientY - g.lastY;
        const totalDist = Math.hypot(t0.clientX - g.startX, t0.clientY - g.startY);
        if (totalDist > 8) {
          g.moved = true;
          clearLongPressTimer();
        }
        g.lastX = t0.clientX;
        g.lastY = t0.clientY;

        const rotDelta = rotateTrackpadDelta(rawDx, rawDy, virtualLandscape);

        if (viewOnly) {
          if (zoomScaleRef.current > 1.05) {
            const maxPanX = Math.max(0, ((zoomScaleRef.current - 1) * stageW) / 2);
            const maxPanY = Math.max(0, ((zoomScaleRef.current - 1) * stageH) / 2);
            updateZoomPan(
              zoomScaleRef.current,
              {
                x: Math.max(-maxPanX, Math.min(maxPanX, panOffsetRef.current.x + rotDelta.dx)),
                y: Math.max(-maxPanY, Math.min(maxPanY, panOffsetRef.current.y + rotDelta.dy)),
              },
              false,
            );
          }
          return;
        }

        if (touchScrollLock && touchInputMode === "direct") {
          if (g.moved) {
            const scrollTarget = g.startInside
              ? { x: g.startNormX, y: g.startNormY }
              : virtualCursorRef.current;
            const now = Date.now();
            const stepX = -rotDelta.dx * 3;
            const stepY = -rotDelta.dy * 3;
            if (g.lastScrollAt > 0) {
              const dt = Math.max(4, Math.min(40, now - g.lastScrollAt));
              g.scrollVelX = g.scrollVelX * 0.4 + (stepX / dt) * 0.6;
              g.scrollVelY = g.scrollVelY * 0.4 + (stepY / dt) * 0.6;
            } else {
              g.scrollVelX = stepX / 16;
              g.scrollVelY = stepY / 16;
            }
            g.lastScrollAt = now;
            g.lastScrollTarget = scrollTarget;
            g.scrollAccumX += stepX;
            g.scrollAccumY += stepY;
            const emitX = Math.trunc(g.scrollAccumX);
            const emitY = Math.trunc(g.scrollAccumY);
            if (emitX !== 0 || emitY !== 0) {
              g.scrollAccumX -= emitX;
              g.scrollAccumY -= emitY;
              clientRef.current?.sendInput({
                type: "mouse_wheel",
                x: scrollTarget.x,
                y: scrollTarget.y,
                deltaX: emitX,
                deltaY: emitY,
                displayId: activeDisplayId,
              });
            }
          }
          return;
        }

        if (touchInputMode === "trackpad") {
          const accel = applyTrackpadAcceleration(rotDelta.dx, rotDelta.dy);
          // Normalize movement against the actual painted video sub-rect so X and Y track 1:1 on tall portrait phones
          const vw = intrinsic.width || telemetry.width || stageW;
          const vh = intrinsic.height || telemetry.height || stageH;
          const paintedSub = computeRenderedVideoSubRect(
            { left: 0, top: 0, width: stageW, height: stageH },
            vw,
            vh,
            fitMode,
          );
          const effectiveW = Math.max(120, paintedSub.width || stageW);
          const effectiveH = Math.max(120, paintedSub.height || stageH);
          // Scale movement inversely with zoom so close-up clicking stays ultra-precise
          const zoomDamping = zoomScaleRef.current > 1.05 ? zoomScaleRef.current : 1;
          const nextX = Math.max(0, Math.min(1, virtualCursorRef.current.x + accel.dx / (effectiveW * zoomDamping)));
          const nextY = Math.max(0, Math.min(1, virtualCursorRef.current.y + accel.dy / (effectiveH * zoomDamping)));
          virtualCursorRef.current = { x: nextX, y: nextY };
          if (g.dragging) {
            syncDragRingPosition(nextX, nextY);
          }
          clientRef.current?.sendInput({
            type: "mouse_move",
            x: nextX,
            y: nextY,
            displayId: activeDisplayId,
          });
          if (zoomScaleRef.current > 1.05) {
            applyAutoFollowForCursor({ x: nextX, y: nextY }, zoomScaleRef.current, panOffsetRef.current);
          }
        } else {
          const mapped = mapClientPoint(t0.clientX, t0.clientY);
          if (mapped.inside) {
            if (!g.dragging && g.moved) {
              g.dragging = true;
              const startPt = g.startInside ? { x: g.startNormX, y: g.startNormY } : mapped;
              clientRef.current?.sendInput({
                type: "mouse_down",
                x: startPt.x,
                y: startPt.y,
                button: "left",
                displayId: activeDisplayId,
              });
            }
            virtualCursorRef.current = { x: mapped.x, y: mapped.y };
            clientRef.current?.sendInput({
              type: "mouse_move",
              x: mapped.x,
              y: mapped.y,
              displayId: activeDisplayId,
            });
          }
        }
      } else if (g.mode === "pinch" && e.touches.length >= 2) {
        const t0 = e.touches[0]!;
        const t1 = e.touches[1]!;
        const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        const midX = (t0.clientX + t1.clientX) / 2;
        const midY = (t0.clientY + t1.clientY) / 2;
        const midDx = midX - g.pinchLastMidX;
        const midDy = midY - g.pinchLastMidY;
        g.pinchLastMidX = midX;
        g.pinchLastMidY = midY;

        const rotMid = rotateTrackpadDelta(midDx, midDy, virtualLandscape);
        const distDelta = Math.abs(dist - g.pinchStartDist);
        // Use cumulative displacement from gesture start (NOT single-frame delta) so smooth 60Hz/120Hz
        // ProMotion two-finger swipes (~2-5px/frame) trigger scrolling immediately and reliably.
        const totalMidMove = Math.hypot(midX - g.pinchStartMidX, midY - g.pinchStartMidY);
        if (distDelta > 14 || totalMidMove > 6) {
          g.twoFingerMoved = true;
        }

        // While zoomed in (> 1.05x), two-finger drag naturally pans the zoomed viewport (and seamlessly
        // pinch-zooms when finger distance changes >= 22px) — single-finger scroll handles remote page
        // scrolling, eliminating the need for awkward three-finger gestures on iOS/Android.
        if (zoomScaleRef.current > 1.05 && g.twoFingerMoved && g.pinchStartDist > 0) {
          const isPinching = g.twoFingerIntent === "zoom" || distDelta >= 22;
          if (isPinching) {
            g.twoFingerIntent = "zoom";
            g.twoFingerIsZoom = true;
          }
          const rawScale = isPinching
            ? Math.max(1, Math.min(4, g.pinchStartScale * (dist / g.pinchStartDist)))
            : zoomScaleRef.current;
          const nextScale = rawScale <= 1.06 ? 1 : rawScale;
          const maxPanX = Math.max(0, ((nextScale - 1) * stageW) / 2);
          const maxPanY = Math.max(0, ((nextScale - 1) * stageH) / 2);
          const nextPan =
            nextScale <= 1.05
              ? { x: 0, y: 0 }
              : {
                  x: Math.max(-maxPanX, Math.min(maxPanX, panOffsetRef.current.x + rotMid.dx)),
                  y: Math.max(-maxPanY, Math.min(maxPanY, panOffsetRef.current.y + rotMid.dy)),
                };
          updateZoomPan(nextScale, nextPan, false);
          return;
        }

        // At 1x scale: lock gesture intent between parallel two-finger scroll vs pinch-zoom so natural
        // finger spacing drift (18-35px during a vertical swipe) never hijacks scrolling into zoom.
        if (g.twoFingerIntent === "pending") {
          if (totalMidMove >= 8 && totalMidMove >= distDelta * 1.15) {
            g.twoFingerIntent = "scroll";
            g.twoFingerIsZoom = false;
          } else if (distDelta >= 26 && distDelta > totalMidMove * 1.1) {
            g.twoFingerIntent = "zoom";
            g.twoFingerIsZoom = true;
          }
        }

        if (g.twoFingerIntent === "zoom" && g.pinchStartDist > 0) {
          const rawScale = Math.max(1, Math.min(4, g.pinchStartScale * (dist / g.pinchStartDist)));
          const nextScale = rawScale <= 1.06 ? 1 : rawScale;
          const maxPanX = Math.max(0, ((nextScale - 1) * stageW) / 2);
          const maxPanY = Math.max(0, ((nextScale - 1) * stageH) / 2);
          const nextPan =
            nextScale <= 1.05
              ? { x: 0, y: 0 }
              : {
                  x: Math.max(-maxPanX, Math.min(maxPanX, panOffsetRef.current.x + rotMid.dx)),
                  y: Math.max(-maxPanY, Math.min(maxPanY, panOffsetRef.current.y + rotMid.dy)),
                };
          updateZoomPan(nextScale, nextPan, false);
        } else if (!viewOnly && g.twoFingerIntent === "scroll") {
          let scrollTarget = virtualCursorRef.current;
          if (touchInputMode === "direct") {
            const mappedMid = mapClientPoint(g.pinchStartMidX, g.pinchStartMidY);
            if (mappedMid.inside) {
              scrollTarget = { x: mappedMid.x, y: mappedMid.y };
              virtualCursorRef.current = scrollTarget;
            }
          }
          const now = Date.now();
          const stepX = -rotMid.dx * 3;
          const stepY = -rotMid.dy * 3;
          if (g.lastScrollAt > 0) {
            const dt = Math.max(4, Math.min(40, now - g.lastScrollAt));
            g.scrollVelX = g.scrollVelX * 0.4 + (stepX / dt) * 0.6;
            g.scrollVelY = g.scrollVelY * 0.4 + (stepY / dt) * 0.6;
          } else {
            g.scrollVelX = stepX / 16;
            g.scrollVelY = stepY / 16;
          }
          g.lastScrollAt = now;
          g.lastScrollTarget = scrollTarget;
          g.scrollAccumX += stepX;
          g.scrollAccumY += stepY;
          const emitX = Math.trunc(g.scrollAccumX);
          const emitY = Math.trunc(g.scrollAccumY);
          if (emitX !== 0 || emitY !== 0) {
            g.scrollAccumX -= emitX;
            g.scrollAccumY -= emitY;
            clientRef.current?.sendInput({
              type: "mouse_wheel",
              x: scrollTarget.x,
              y: scrollTarget.y,
              deltaX: emitX,
              deltaY: emitY,
              displayId: activeDisplayId,
            });
          }
        }
      }
    },
    [
      activeDisplayId,
      applyAutoFollowForCursor,
      clearLongPressTimer,
      connectionState,
      fitMode,
      getActiveMediaElement,
      getMediaIntrinsicSize,
      mapClientPoint,
      syncDragRingPosition,
      telemetry.height,
      telemetry.width,
      touchInputMode,
      touchScrollLock,
      updateZoomPan,
      viewOnly,
      virtualLandscape,
    ],
  );

  const handleStageTouchEnd = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      lastInteractionAtRef.current = Date.now();
      clearLongPressTimer();
      const g = touchGestureRef.current;
      g.lastTouchEndAt = Date.now();
      if (connectionState !== "connected") {
        g.mode = "none";
        g.longPressTriggered = false;
        return;
      }

      if (g.mode === "single" && e.touches.length === 0) {
        if (g.longPressTriggered) {
          g.longPressTriggered = false;
          g.mode = "none";
          return;
        }
        const cur = virtualCursorRef.current;
        if (g.dragging) {
          g.dragging = false;
          setIsTrackpadDragging(false);
          clientRef.current?.sendInput({
            type: "mouse_up",
            x: cur.x,
            y: cur.y,
            button: "left",
            displayId: activeDisplayId,
          });
        } else if (!g.moved && !viewOnly && Date.now() - g.startTime < 360) {
          const now = Date.now();
          const point =
            touchInputMode === "direct"
              ? mapClientPoint(g.startX, g.startY)
              : { x: cur.x, y: cur.y, inside: true };

          if (point.inside) {
            virtualCursorRef.current = { x: point.x, y: point.y };
            const isSameSpot = Math.hypot(g.startX - g.lastTapX, g.startY - g.lastTapY) <= 36;
            if (now - g.lastTapTime < 320 && isSameSpot) {
              g.lastTapTime = 0;
              showTouchRipple(point.x, point.y, "double");
              clientRef.current?.sendInput({
                type: "mouse_dblclick",
                x: point.x,
                y: point.y,
                button: "left",
                displayId: activeDisplayId,
              });
            } else {
              g.lastTapTime = now;
              g.lastTapX = g.startX;
              g.lastTapY = g.startY;
              showTouchRipple(point.x, point.y, "left");
              clientRef.current?.sendInput({
                type: "mouse_down",
                x: point.x,
                y: point.y,
                button: "left",
                displayId: activeDisplayId,
              });
              clientRef.current?.sendInput({
                type: "mouse_up",
                x: point.x,
                y: point.y,
                button: "left",
                displayId: activeDisplayId,
              });
            }
            triggerHaptic("light");
          }
        } else if (touchScrollLock && touchInputMode === "direct" && g.moved && !viewOnly && g.lastScrollAt > 0 && Date.now() - g.lastScrollAt < 95) {
          startScrollInertia(g.scrollVelX, g.scrollVelY, g.lastScrollTarget, activeDisplayId);
        }
        if (g.zoomPanDirty) {
          updateZoomPan(zoomScaleRef.current, panOffsetRef.current, true);
        }
        g.mode = "none";
        g.lastScrollAt = 0;
        g.scrollVelX = 0;
        g.scrollVelY = 0;
      } else if (g.mode === "pinch" && e.touches.length === 0) {
        if (!g.twoFingerMoved && !viewOnly && Date.now() - g.twoFingerStartTime < 360) {
          let target = virtualCursorRef.current;
          if (touchInputMode === "direct") {
            const mappedMid = mapClientPoint(g.pinchStartMidX, g.pinchStartMidY);
            if (mappedMid.inside) {
              target = { x: mappedMid.x, y: mappedMid.y };
              virtualCursorRef.current = target;
            }
          }
          showTouchRipple(target.x, target.y, "right");
          clientRef.current?.sendInput({
            type: "mouse_down",
            x: target.x,
            y: target.y,
            button: "right",
            displayId: activeDisplayId,
          });
          clientRef.current?.sendInput({
            type: "mouse_up",
            x: target.x,
            y: target.y,
            button: "right",
            displayId: activeDisplayId,
          });
          triggerHaptic("medium");
        } else if (
          g.twoFingerIntent === "scroll" &&
          !viewOnly &&
          g.lastScrollAt > 0 &&
          Date.now() - g.lastScrollAt < 95
        ) {
          startScrollInertia(g.scrollVelX, g.scrollVelY, g.lastScrollTarget, activeDisplayId);
        }
        if (g.zoomPanDirty) {
          updateZoomPan(zoomScaleRef.current, panOffsetRef.current, true);
        }
        g.mode = "none";
        g.twoFingerIntent = "pending";
        g.scrollAccumX = 0;
        g.scrollAccumY = 0;
        g.scrollVelX = 0;
        g.scrollVelY = 0;
        g.lastScrollAt = 0;
      }
    },
    [
      activeDisplayId,
      clearLongPressTimer,
      connectionState,
      mapClientPoint,
      showTouchRipple,
      startScrollInertia,
      touchInputMode,
      touchScrollLock,
      updateZoomPan,
      viewOnly,
    ],
  );

  const handleStageTouchCancel = useCallback(() => {
    clearLongPressTimer();
    stopScrollInertia();
    const g = touchGestureRef.current;
    g.lastTouchEndAt = Date.now();
    if (g.dragging) {
      const cur = virtualCursorRef.current;
      g.dragging = false;
      setIsTrackpadDragging(false);
      clientRef.current?.sendInput({
        type: "mouse_up",
        x: cur.x,
        y: cur.y,
        button: "left",
        displayId: activeDisplayId,
      });
    }
    if (g.zoomPanDirty) {
      updateZoomPan(zoomScaleRef.current, panOffsetRef.current, true);
    }
    g.longPressTriggered = false;
    g.twoFingerIntent = "pending";
    g.scrollAccumX = 0;
    g.scrollAccumY = 0;
    g.scrollVelX = 0;
    g.scrollVelY = 0;
    g.lastScrollAt = 0;
    g.mode = "none";
  }, [activeDisplayId, clearLongPressTimer, stopScrollInertia, updateZoomPan]);

  // Touch bar controls & latched modifier combos
  const toggleModifierLatch = useCallback((mod: keyof LatchedModifiers) => {
    triggerHaptic("light");
    setLatchedModifiers((prev) => ({ ...prev, [mod]: !prev[mod] }));
  }, []);

  const handleQuickZoomToggle = useCallback(() => {
    triggerHaptic("light");
    if (zoomScaleRef.current > 1.05) {
      updateZoomPan(1, { x: 0, y: 0 });
      return;
    }
    const targetScale = 2;
    updateZoomPan(targetScale, { x: 0, y: 0 });
    applyAutoFollowForCursor(virtualCursorRef.current, targetScale, { x: 0, y: 0 });
  }, [applyAutoFollowForCursor, updateZoomPan]);

  const sendVirtualMouseClick = useCallback(
    (button: RemoteDesktopMouseButton) => {
      if (viewOnly || !clientRef.current) return;
      triggerHaptic("light");
      const cur = virtualCursorRef.current;
      showTouchRipple(cur.x, cur.y, button === "right" ? "right" : "left");
      clientRef.current.sendInput({
        type: "mouse_down",
        x: cur.x,
        y: cur.y,
        button,
        displayId: activeDisplayId,
      });
      clientRef.current.sendInput({
        type: "mouse_up",
        x: cur.x,
        y: cur.y,
        button,
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, showTouchRipple, viewOnly],
  );

  const sendTouchScroll = useCallback(
    (deltaY: number) => {
      if (viewOnly || !clientRef.current) return;
      triggerHaptic("light");
      const cur = virtualCursorRef.current;
      clientRef.current.sendInput({
        type: "mouse_wheel",
        x: cur.x,
        y: cur.y,
        deltaX: 0,
        deltaY,
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, viewOnly],
  );

  const sendTouchKey = useCallback(
    (keyToken: string, codeOverride?: string) => {
      if (viewOnly || !clientRef.current) return;
      triggerHaptic("light");
      const mods: string[] = [];
      if (latchedModifiers.ctrl) mods.push("Control");
      if (latchedModifiers.meta) mods.push("Meta");
      if (latchedModifiers.alt) mods.push("Alt");
      if (latchedModifiers.shift) mods.push("Shift");

      if (mods.length > 0) {
        const normalizedKey = keyToken.length === 1 ? keyToken.toLowerCase() : keyToken;
        clientRef.current.sendShortcut([...mods, normalizedKey]);
        setLatchedModifiers(EMPTY_LATCH);
        return;
      }

      const code = codeOverride || (keyToken.length === 1 ? `Key${keyToken.toUpperCase()}` : keyToken);
      clientRef.current.sendInput({ type: "key_down", code, key: keyToken });
      clientRef.current.sendInput({ type: "key_up", code, key: keyToken });
    },
    [latchedModifiers, viewOnly],
  );

  const resetImeInputElement = useCallback((el: HTMLInputElement | null) => {
    if (!el) return;
    el.value = IME_SENTINEL;
    try {
      el.setSelectionRange(IME_SENTINEL.length, IME_SENTINEL.length);
    } catch {
      // Some environments do not support setSelectionRange on unfocused inputs
    }
  }, []);

  const flashImeEcho = useCallback((text: string) => {
    const compact = text.length > 18 ? `${text.slice(0, 18)}…` : text;
    setImeLiveEcho(compact);
    if (imeEchoTimerRef.current !== null) clearTimeout(imeEchoTimerRef.current);
    imeEchoTimerRef.current = setTimeout(() => {
      imeEchoTimerRef.current = null;
      setImeLiveEcho(null);
    }, 1400);
  }, []);

  const flushDirectImeText = useCallback(
    (rawText: string, source: "change" | "compositionend") => {
      const cleaned = rawText.replace(/\u200B/g, "");
      if (!cleaned) return;
      const now = Date.now();
      if (
        source === "change" &&
        cleaned === lastImeFlushRef.current.text &&
        now - lastImeFlushRef.current.at < 80
      ) {
        return;
      }
      lastImeFlushRef.current = { text: cleaned, at: now };

      if (viewOnly || !clientRef.current) return;
      if (cleaned === "\n" || cleaned === "\r\n") {
        sendTouchKey("Enter", "Enter");
        return;
      }
      if (hasAnyLatch && cleaned.length === 1) {
        sendTouchKey(cleaned);
        flashImeEcho(cleaned);
        return;
      }
      clientRef.current.sendText(cleaned);
      flashImeEcho(cleaned);
    },
    [flashImeEcho, hasAnyLatch, sendTouchKey, viewOnly],
  );

  const openDirectKeyboard = useCallback(() => {
    imeOpenRef.current = true;
    imeComposingRef.current = false;
    setImeOpen(true);
    setImeComposing(false);
    const el = imeInputRef.current;
    if (el) {
      resetImeInputElement(el);
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
      try {
        el.setSelectionRange(IME_SENTINEL.length, IME_SENTINEL.length);
      } catch {
        // Ignore selection error
      }
    }
  }, [resetImeInputElement]);

  const closeDirectKeyboard = useCallback(() => {
    imeOpenRef.current = false;
    imeComposingRef.current = false;
    setImeOpen(false);
    setImeComposing(false);
    setImeLiveEcho(null);
    const el = imeInputRef.current;
    if (el) {
      resetImeInputElement(el);
      el.blur();
    }
  }, [resetImeInputElement]);

  const handleImeChange = useCallback(
    (e: ReactChangeEvent<HTMLInputElement>) => {
      const el = e.currentTarget;
      if (!imeOpenRef.current) {
        resetImeInputElement(el);
        return;
      }
      if (imeComposingRef.current) {
        return;
      }
      const raw = el.value;
      if (raw.length === 0) {
        // Mobile soft keyboard Backspace deleted the sentinel character
        resetImeInputElement(el);
        sendTouchKey("Backspace", "Backspace");
        return;
      }
      const cleaned = raw.replace(/\u200B/g, "");
      resetImeInputElement(el);
      if (cleaned.length > 0) {
        flushDirectImeText(cleaned, "change");
      }
    },
    [flushDirectImeText, resetImeInputElement, sendTouchKey],
  );

  const handleImeCompositionStart = useCallback(() => {
    imeComposingRef.current = true;
    setImeComposing(true);
  }, []);

  const handleImeCompositionEnd = useCallback(
    (e: ReactCompositionEvent<HTMLInputElement>) => {
      imeComposingRef.current = false;
      setImeComposing(false);
      const el = e.currentTarget;
      const fromValue = el.value.replace(/\u200B/g, "");
      const fromData = (e.data || "").replace(/\u200B/g, "");
      const committed = fromValue || fromData;
      resetImeInputElement(el);
      if (committed.length > 0) {
        flushDirectImeText(committed, "compositionend");
      }
    },
    [flushDirectImeText, resetImeInputElement],
  );

  const handleImeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (imeComposingRef.current || e.nativeEvent.isComposing) return;
      if (e.key === "Enter") {
        e.preventDefault();
        sendTouchKey("Enter", "Enter");
      } else if (e.key === "Backspace") {
        e.preventDefault();
        sendTouchKey("Backspace", "Backspace");
      } else if (e.key === "Tab") {
        e.preventDefault();
        sendTouchKey("Tab", "Tab");
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeDirectKeyboard();
      }
    },
    [closeDirectKeyboard, sendTouchKey],
  );

  const handleToggleOrientation = useCallback(() => {
    triggerHaptic("light");
    setActivePopover(null);
    updateZoomPan(1, { x: 0, y: 0 });
    if (virtualLandscape) {
      setVirtualLandscape(false);
      setMobileOrientation("portrait");
      return;
    }
    if (typeof window !== "undefined" && window.innerWidth > window.innerHeight) {
      setMobileOrientation("portrait");
      return;
    }
    setMobileOrientation("landscape");
    if (typeof window === "undefined" || window.innerHeight >= window.innerWidth) {
      setVirtualLandscape(true);
    }
  }, [updateZoomPan, virtualLandscape]);

  const handleToggleFullscreen = useCallback(async () => {
    if (typeof document === "undefined") return;
    const vdoc = document as VendorDocument;
    const fsActive = Boolean(
      document.fullscreenElement || vdoc.webkitFullscreenElement || vdoc.mozFullScreenElement,
    );

    if (fsActive) {
      try {
        (navigator as NavigatorWithKeyboardLock).keyboard?.unlock?.();
      } catch {
        // Ignore unlock error
      }
      try {
        if (typeof document.exitFullscreen === "function") {
          await document.exitFullscreen();
        } else if (typeof vdoc.webkitExitFullscreen === "function") {
          await vdoc.webkitExitFullscreen();
        }
      } catch {
        setImmersiveFullscreen(false);
      }
      return;
    }

    if (immersiveFullscreen) {
      setImmersiveFullscreen(false);
      return;
    }

    const rootEl = rootRef.current as VendorElement | null;
    if (rootEl) {
      try {
        if (typeof rootEl.requestFullscreen === "function") {
          await rootEl.requestFullscreen();
          try {
            await (navigator as NavigatorWithKeyboardLock).keyboard?.lock?.(FULLSCREEN_LOCK_KEYS);
          } catch {
            // Keyboard Lock API only supported on Chromium desktop
          }
          return;
        }
        if (typeof rootEl.webkitRequestFullscreen === "function") {
          await rootEl.webkitRequestFullscreen();
          return;
        }
      } catch {
        // Fall through to pseudo-fullscreen on iOS Safari / WKWebView
      }
    }
    setImmersiveFullscreen(true);
  }, [immersiveFullscreen]);

  const handleToggleAudio = useCallback(() => {
    const next = !audioEnabled;
    setAudioEnabled(next);
    writeStoredAudioEnabled(next);
    if (videoRef.current) {
      videoRef.current.muted = !next;
      if (next) {
        void videoRef.current.play?.().catch(() => {
          // Ignore playback error if media track is still negotiating
        });
      }
    }
    clientRef.current?.setAudio(next);
  }, [audioEnabled]);

  const handlePushClipboard = useCallback(async () => {
    setActivePopover(null);
    const client = clientRef.current;
    if (!client || viewOnly) return;
    try {
      const hasReadText =
        typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";
      const hasRead =
        typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function";

      if (hasReadText) {
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            const ok = await client.syncClipboardToHost(text);
            if (ok) {
              lastSyncedClipboardRef.current = text;
              showToast("info", copy.clipboardPushed);
              return;
            }
          }
        } catch {
          // Fall through to image read when text read fails or is empty
        }
      }

      if (hasRead && typeof client.syncClipboardImageToHost === "function") {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imageMime = item.types?.find(
              (t) => t === "image/png" || t === "image/jpeg" || t === "image/webp",
            );
            if (imageMime) {
              const blob = await item.getType(imageMime);
              if (blob && blob.size > 0) {
                const ok = await client.syncClipboardImageToHost(blob);
                if (ok) {
                  const digest = await computeBlobDigest(blob, imageMime);
                  if (digest) lastSyncedClipboardImageRef.current = digest;
                  showToast("info", copy.clipboardImagePushed);
                  return;
                }
              }
            }
          }
        } catch {
          // Fall through
        }
      }

      if (!hasReadText && !hasRead) {
        const ok = await client.syncClipboardToHost();
        showToast(ok ? "info" : "warn", ok ? copy.clipboardPushed : copy.clipboardPushFailed);
        return;
      }

      showToast("warn", copy.clipboardPushFailed);
    } catch {
      showToast("warn", copy.clipboardPushFailed);
    }
  }, [copy.clipboardImagePushed, copy.clipboardPushFailed, copy.clipboardPushed, showToast, viewOnly]);

  const handlePullClipboard = useCallback(() => {
    if (!clientRef.current) return;
    clientRef.current.pullClipboardFromHost();
  }, []);

  const handleCopyPulledLocally = useCallback(async () => {
    if (!pulledClipboard || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(pulledClipboard);
      showToast("info", copy.clipboardPulled);
    } catch {
      // Clipboard write blocked
    }
  }, [copy.clipboardPulled, pulledClipboard, showToast]);

  const handleCopyPulledImageLocally = useCallback(async () => {
    if (!pulledClipboardImage) return;
    if (
      typeof navigator === "undefined" ||
      typeof navigator.clipboard?.write !== "function" ||
      typeof ClipboardItem === "undefined"
    ) {
      showToast("warn", copy.clipboardImageCopyFailed);
      return;
    }
    try {
      const bytes = base64ToUint8Array(pulledClipboardImage.b64);
      const blob = new Blob([bytes], { type: pulledClipboardImage.mime });
      await navigator.clipboard.write([new ClipboardItem({ [pulledClipboardImage.mime]: blob })]);
      showToast("info", copy.clipboardImagePulled);
    } catch {
      showToast("warn", copy.clipboardImageCopyFailed);
    }
  }, [copy.clipboardImageCopyFailed, copy.clipboardImagePulled, pulledClipboardImage, showToast]);

  const handleToggleAutoClipboard = useCallback(() => {
    const next = !clipboardSyncEnabled;
    setClipboardSyncEnabled(next);
    clientRef.current?.setClipboardSync?.(next && !viewOnly);
    showToast("info", next ? copy.autoClipboardEnabled : copy.autoClipboardDisabled);
  }, [clipboardSyncEnabled, copy.autoClipboardDisabled, copy.autoClipboardEnabled, showToast, viewOnly]);

  const handleToggleSwapCmdCtrl = useCallback(() => {
    const next = !swapCmdCtrl;
    setSwapCmdCtrlOverride(next);
    showToast("info", next ? copy.swapCmdCtrlEnabled : copy.swapCmdCtrlDisabled);
  }, [copy.swapCmdCtrlDisabled, copy.swapCmdCtrlEnabled, showToast, swapCmdCtrl]);

  const handleToggleLocalCursor = useCallback(() => {
    const next = !showLocalCursor;
    setShowLocalCursorOverride(next);
    showToast("info", next ? copy.showLocalCursorEnabled : copy.showLocalCursorDisabled);
  }, [copy.showLocalCursorDisabled, copy.showLocalCursorEnabled, showLocalCursor, showToast]);

  const handleSelectCodecPreference = useCallback(
    (nextPref: RemoteDesktopCodecPreference) => {
      const normalized = normalizeRemoteDesktopCodecPreference(nextPref);
      setCodecPreferenceState(normalized);
      writeStoredCodecPreference(normalized);
      void Promise.resolve(clientRef.current?.setCodecPreference?.(normalized)).catch(() => undefined);
      showToast(
        "info",
        normalized === "sharp" ? copy.codecSwitchedSharp : copy.codecSwitchedCompat,
      );
    },
    [copy.codecSwitchedCompat, copy.codecSwitchedSharp, showToast],
  );

  const handleRefreshScreen = useCallback(() => {
    clientRef.current?.requestKeyframe?.();
    showToast("info", copy.refreshSent);
    setActivePopover(null);
  }, [copy.refreshSent, showToast]);

  const handleLockScreen = useCallback(() => {
    if (viewOnly) return;
    clientRef.current?.lockScreen?.();
    showToast("info", copy.lockScreenSent);
    setActivePopover(null);
  }, [copy.lockScreenSent, showToast, viewOnly]);

  const handleToggleAutoLock = useCallback(() => {
    if (viewOnly) return;
    const next = !autoLockEnabled;
    setAutoLockEnabled(next);
    clientRef.current?.setAutoLock?.(next);
    showToast("info", next ? copy.autoLockEnabled : copy.autoLockDisabled);
  }, [autoLockEnabled, copy.autoLockDisabled, copy.autoLockEnabled, showToast, viewOnly]);

  const handleTogglePrivacyScreen = useCallback(() => {
    if (viewOnly) return;
    const next = !privacyScreenEnabled;
    setPrivacyScreenEnabled(next);
    const sent = clientRef.current?.setPrivacyScreen?.(next);
    if (sent === false) {
      setPrivacyScreenEnabled(!next);
      showToast("warn", copy.privacyScreenUnsupported);
      return;
    }
    showToast("info", next ? copy.privacyScreenEnabled : copy.privacyScreenDisabled);
  }, [
    copy.privacyScreenDisabled,
    copy.privacyScreenEnabled,
    copy.privacyScreenUnsupported,
    privacyScreenEnabled,
    showToast,
    viewOnly,
  ]);

  const loadRemoteDirectory = useCallback(
    async (targetPath?: string) => {
      const client = clientRef.current;
      if (!client?.listRemoteDirectory) {
        setFsLoading(false);
        setFsError(copy.fsUnsupported);
        return;
      }
      const reqSeq = ++fsListReqSeqRef.current;
      setFsLoading(true);
      setFsError(null);
      try {
        const res = await client.listRemoteDirectory(targetPath);
        if (reqSeq !== fsListReqSeqRef.current) return;
        setFsCurrentPath(res.path || targetPath || "");
        setFsParentPath(res.parentPath);
        if (Array.isArray(res.roots) && res.roots.length > 0) {
          setFsRoots(res.roots);
        }
        setFsEntries(Array.isArray(res.entries) ? res.entries : []);
        setFsError(res.error || null);
      } catch (err) {
        if (reqSeq !== fsListReqSeqRef.current) return;
        setFsError(err instanceof Error ? err.message : copy.fsUnsupported);
      } finally {
        if (reqSeq === fsListReqSeqRef.current) {
          setFsLoading(false);
        }
      }
    },
    [copy.fsUnsupported],
  );

  const handleOpenFileBrowser = useCallback(() => {
    if (viewOnly || connectionState !== "connected") return;
    setActivePopover(null);
    setFsSearch("");
    setFsBrowserOpen(true);
    void loadRemoteDirectory(fsCurrentPath || undefined);
  }, [connectionState, fsCurrentPath, loadRemoteDirectory, viewOnly]);

  const startFileTransfer = useCallback(
    (file: File, targetDir?: string) => {
      if (viewOnly || connectionState !== "connected") return;
      if (file.size > REMOTE_DESKTOP_MAX_FILE_BYTES) {
        showToast("warn", copy.fileTooLarge);
        return;
      }
      const client = clientRef.current;
      if (!client?.sendFile) {
        showToast("warn", copy.fileSendFailed);
        return;
      }
      if (fileClearTimerRef.current !== null) {
        clearTimeout(fileClearTimerRef.current);
        fileClearTimerRef.current = null;
      }
      let cancelFn = () => {
        // Bound after handle returns
      };
      const onProgress = (progress: RemoteDesktopFileProgress) => {
        setFileTransfer({
          transferId: progress.transferId,
          direction: "upload",
          name: progress.name,
          transferredBytes: progress.sentBytes,
          totalBytes: progress.totalBytes,
          status: progress.status === "sending" ? "active" : progress.status,
          savedPath: progress.savedPath,
          error: progress.error,
          cancel: cancelFn,
        });
      };
      const handle = targetDir
        ? client.sendFile(file, { onProgress, targetDir })
        : client.sendFile(file, onProgress);
      cancelFn = handle.cancel;
      setFileTransfer((prev) =>
        prev && prev.transferId === handle.transferId
          ? { ...prev, cancel: handle.cancel }
          : {
              transferId: handle.transferId,
              direction: "upload",
              name: file.name,
              transferredBytes: 0,
              totalBytes: file.size,
              status: "active",
              cancel: handle.cancel,
            },
      );
      void handle.promise.then((res) => {
        if (res.ok) {
          const suffix = res.savedPath ? ` (${res.savedPath})` : "";
          showToast("info", `${copy.fileSent}${suffix}`);
          if (targetDir && fsBrowserOpen && targetDir === fsCurrentPath) {
            void loadRemoteDirectory(targetDir);
          }
          fileClearTimerRef.current = setTimeout(() => {
            fileClearTimerRef.current = null;
            setFileTransfer((cur) => (cur?.transferId === handle.transferId ? null : cur));
          }, 2500);
        } else {
          showToast("warn", res.error || copy.fileSendFailed);
          setFileTransfer((cur) => (cur?.transferId === handle.transferId ? null : cur));
        }
      });
    },
    [
      connectionState,
      copy.fileSendFailed,
      copy.fileSent,
      copy.fileTooLarge,
      fsBrowserOpen,
      fsCurrentPath,
      loadRemoteDirectory,
      showToast,
      viewOnly,
    ],
  );

  const handleDownloadRemoteFile = useCallback(
    (entry: RemoteDesktopFsEntry) => {
      if (viewOnly || connectionState !== "connected" || entry.isDir) return;
      if (entry.size > REMOTE_DESKTOP_MAX_FILE_BYTES) {
        showToast("warn", copy.fileTooLarge);
        return;
      }
      const client = clientRef.current;
      if (!client?.downloadRemoteFile) {
        showToast("warn", copy.fsDownloadFailed);
        return;
      }
      if (fileClearTimerRef.current !== null) {
        clearTimeout(fileClearTimerRef.current);
        fileClearTimerRef.current = null;
      }
      let cancelFn = () => {
        // Bound after handle returns
      };
      const handle = client.downloadRemoteFile(entry.path, (progress) => {
        setFileTransfer({
          transferId: progress.transferId,
          direction: "download",
          name: progress.name || entry.name,
          transferredBytes: progress.receivedBytes,
          totalBytes: progress.totalBytes || entry.size,
          status: progress.status === "downloading" ? "active" : progress.status,
          error: progress.error,
          cancel: cancelFn,
        });
      });
      cancelFn = handle.cancel;
      setFileTransfer((prev) =>
        prev && prev.transferId === handle.transferId
          ? { ...prev, cancel: handle.cancel }
          : {
              transferId: handle.transferId,
              direction: "download",
              name: entry.name,
              transferredBytes: 0,
              totalBytes: entry.size,
              status: "active",
              cancel: handle.cancel,
            },
      );
      void handle.promise.then((res) => {
        if (res.ok) {
          if (
            typeof document !== "undefined" &&
            typeof URL !== "undefined" &&
            typeof URL.createObjectURL === "function"
          ) {
            const blobUrl = URL.createObjectURL(res.blob);
            const anchor = document.createElement("a");
            anchor.href = blobUrl;
            anchor.download = res.name || entry.name;
            anchor.style.display = "none";
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            setTimeout(() => {
              try {
                URL.revokeObjectURL(blobUrl);
              } catch {
                // Ignore revoke errors
              }
            }, 2000);
          }
          showToast("info", `${copy.fsDownloadDone}: ${res.name || entry.name}`);
          fileClearTimerRef.current = setTimeout(() => {
            fileClearTimerRef.current = null;
            setFileTransfer((cur) => (cur?.transferId === handle.transferId ? null : cur));
          }, 2500);
        } else {
          showToast("warn", res.error || copy.fsDownloadFailed);
          setFileTransfer((cur) => (cur?.transferId === handle.transferId ? null : cur));
        }
      });
    },
    [
      connectionState,
      copy.fileTooLarge,
      copy.fsDownloadDone,
      copy.fsDownloadFailed,
      showToast,
      viewOnly,
    ],
  );

  const handleOpenFilePicker = useCallback(() => {
    setActivePopover(null);
    uploadTargetDirRef.current = undefined;
    fileInputRef.current?.click();
  }, []);

  const handleUploadToCurrentRemoteDir = useCallback(() => {
    if (viewOnly) return;
    uploadTargetDirRef.current = fsCurrentPath || undefined;
    fileInputRef.current?.click();
  }, [fsCurrentPath, viewOnly]);

  const handleFileInputChange = useCallback(
    (e: ReactChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      const targetDir = uploadTargetDirRef.current;
      uploadTargetDirRef.current = undefined;
      if (file) {
        startFileTransfer(file, targetDir);
      }
    },
    [startFileTransfer],
  );

  const handleStageDragEnter = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (viewOnly || connectionState !== "connected") return;
      const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
      if (!hasFiles) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsFileDragActive(true);
    },
    [connectionState, viewOnly],
  );

  const handleStageDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (viewOnly || connectionState !== "connected") return;
      const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
      if (!hasFiles) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    [connectionState, viewOnly],
  );

  const handleStageDragLeave = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    if (!isFileDragActive) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsFileDragActive(false);
    }
  }, [isFileDragActive]);

  const handleStageDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsFileDragActive(false);
      if (viewOnly || connectionState !== "connected") return;
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        startFileTransfer(file);
      }
    },
    [connectionState, startFileTransfer, viewOnly],
  );

  const shortcutsList = useMemo(
    () => (hostIsMac ? MAC_SHORTCUTS : WIN_SHORTCUTS),
    [hostIsMac],
  );

  const visibleFsEntries = useMemo(() => {
    const q = fsSearch.trim().toLowerCase();
    const filtered = q
      ? fsEntries.filter((entry) => entry.name.toLowerCase().includes(q))
      : fsEntries;
    return [...filtered].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
  }, [fsEntries, fsSearch]);

  const cursorPositionPct = useMemo(() => {
    const boxW = videoMetrics.width || (virtualLandscape ? viewportSize.height : viewportSize.width) || 1920;
    const boxH = videoMetrics.height || (virtualLandscape ? viewportSize.width : viewportSize.height) || 1080;
    const vw = videoMetrics.videoWidth || telemetry.width || boxW;
    const vh = videoMetrics.videoHeight || telemetry.height || boxH;
    return mapVideoNormalizedToElementPercent(
      virtualCursor.x,
      virtualCursor.y,
      { left: 0, top: 0, width: boxW, height: boxH },
      vw,
      vh,
      fitMode,
    );
  }, [
    fitMode,
    telemetry.height,
    telemetry.width,
    videoMetrics.height,
    videoMetrics.videoHeight,
    videoMetrics.videoWidth,
    videoMetrics.width,
    viewportSize.height,
    viewportSize.width,
    virtualCursor.x,
    virtualCursor.y,
    virtualLandscape,
  ]);

  const connectionRouteLabel =
    telemetry.connectionType === "p2p"
      ? copy.p2pDirect
      : telemetry.connectionType === "turn"
        ? copy.turnRelay
        : copy.routePending;

  const isNativePipeline = nativeVideoActive || telemetry.pipeline === "native";
  const effectiveCodecLabel = nativeVideoActive
    ? nativeVideoInfo?.codec === "hevc"
      ? "H.265"
      : nativeVideoInfo?.codec === "h264"
        ? "H.264"
        : telemetry.codec
    : telemetry.codec;
  const effectiveEncoderLabel = formatEncoderLabel(
    nativeVideoInfo?.encoder ?? telemetry.encoder,
    effectiveCodecLabel,
  );
  const qualityLimitationLabel = formatQualityLimitationLabel(
    telemetry.qualityLimitationReason,
    copy,
  );
  const engineBadgeText = isNativePipeline
    ? effectiveEncoderLabel
      ? `${copy.gpuHwBadge} · ${effectiveEncoderLabel}`
      : copy.gpuHwBadge
    : effectiveEncoderLabel
      ? `${copy.webrtcBadge} · ${effectiveEncoderLabel}`
      : copy.webrtcBadge;
  const nativeEngineModeLabel =
    nativePipelineEngine === "worker"
      ? "Worker GPU"
      : nativePipelineEngine === "main"
        ? "Main GPU"
        : null;

  const liveStreamWidth = telemetry.width || videoMetrics.videoWidth || null;
  const liveStreamHeight = telemetry.height || videoMetrics.videoHeight || null;
  const liveResolutionText =
    liveStreamWidth && liveStreamHeight ? `${liveStreamWidth}×${liveStreamHeight}` : null;
  const bitrateCompact = formatBitrateCompact(telemetry.bitrateKbps);
  const liveStreamSummary = useMemo(() => {
    const parts: string[] = [];
    if (liveResolutionText) parts.push(liveResolutionText);
    if (effectiveCodecLabel) parts.push(effectiveCodecLabel);
    const bitrateFull = formatBitrateMbps(telemetry.bitrateKbps);
    if (bitrateFull) parts.push(bitrateFull);
    return parts.length > 0 ? parts.join(" · ") : null;
  }, [effectiveCodecLabel, liveResolutionText, telemetry.bitrateKbps]);

  const statusDotColor =
    connectionState === "connected"
      ? "var(--aurora-success)"
      : connectionState === "reconnecting" || connectionState === "connecting"
        ? "var(--aurora-warn)"
        : "var(--aurora-danger)";

  const activeDisplay = displays.find((d) => d.id === activeDisplayId) ?? displays[0];
  const terminalFallbackHref = `/ask?device=${encodeURIComponent(deviceId)}`;

  const showGuidanceScreen =
    connectionState === "idle" || connectionState === "disconnected" || connectionState === "failed";

  const pipWidthPx = pipCollapsed ? undefined : isCompactTopBar ? 236 : pipLarge ? 480 : 320;
  const pipHeightPx = pipCollapsed ? undefined : isCompactTopBar ? 162 : pipLarge ? 310 : 212;
  const defaultPipStyle: CSSProperties = isCompactTopBar
    ? {
        top: "calc(10px + env(safe-area-inset-top, 0px))",
        right: "10px",
      }
    : {
        bottom: "18px",
        right: "18px",
      };

  const rootStyle: CSSProperties = backgroundMode
    ? {
        position: "fixed",
        zIndex: 45,
        ...(effectivePipPos
          ? { left: `${effectivePipPos.x}px`, top: `${effectivePipPos.y}px` }
          : defaultPipStyle),
        ...(pipWidthPx ? { width: `${pipWidthPx}px` } : { maxWidth: "calc(100vw - 20px)" }),
        ...(pipHeightPx ? { height: `${pipHeightPx}px` } : {}),
        borderRadius: pipCollapsed ? "9999px" : "16px",
        backgroundColor: disableVideoBackdropBlur ? "rgba(18, 20, 25, 0.96)" : "rgba(18, 20, 25, 0.94)",
        ...glassBackdrop("blur(24px) saturate(170%)"),
        border: "1px solid rgba(255, 255, 255, 0.16)",
        boxShadow: "0 16px 44px rgba(0, 0, 0, 0.52)",
        color: "#F5F5F7",
      }
    : virtualLandscape
      ? {
          position: "fixed",
          top: "50%",
          left: "50%",
          width: `${viewportSize.height}px`,
          height: `${viewportSize.width}px`,
          transform: "translate(-50%, -50%) rotate(90deg)",
          transformOrigin: "center center",
          zIndex: 50,
          backgroundColor: "#0B0D10",
          color: "#F5F5F7",
        }
      : immersiveFullscreen || portalManaged
        ? {
            position: "fixed",
            inset: 0,
            zIndex: 50,
            backgroundColor: "#0B0D10",
            color: "#F5F5F7",
          }
        : {
            backgroundColor: "#0B0D10",
            color: "#F5F5F7",
          };

  const handleBackClick = useCallback(
    (e: { preventDefault: () => void }) => {
      void disconnectSession(true);
      if (onExitSession) {
        e.preventDefault();
        onExitSession();
      }
    },
    [disconnectSession, onExitSession],
  );

  const handleSelectSwitchDevice = useCallback(
    (targetId: string, devName: string) => {
      setActivePopover(null);
      if (targetId === deviceId) return;
      void disconnectSession(true);
      if (onSwitchDevice) {
        onSwitchDevice(targetId, devName);
      } else if (typeof window !== "undefined") {
        const nextHref = buildRemoteDesktopHref(targetId, {
          name: devName,
          from: safeBackHref,
          viewOnly,
        });
        window.location.assign(nextHref);
      }
    },
    [deviceId, disconnectSession, onSwitchDevice, safeBackHref, viewOnly],
  );

  const topSafePaddingLeft = virtualLandscape
    ? "max(8px, env(safe-area-inset-top, 0px))"
    : "max(8px, env(safe-area-inset-left, 0px))";
  const topSafePaddingRight = virtualLandscape
    ? "max(8px, env(safe-area-inset-bottom, 0px))"
    : "max(8px, env(safe-area-inset-right, 0px))";
  const topBarOffset = virtualLandscape ? "8px" : "calc(8px + env(safe-area-inset-top, 0px))";
  const popoverTopOffset = virtualLandscape ? "56px" : "calc(60px + env(safe-area-inset-top, 0px))";

  const transferPercent =
    fileTransfer && fileTransfer.totalBytes > 0
      ? Math.min(100, Math.round((fileTransfer.transferredBytes / fileTransfer.totalBytes) * 100))
      : 100;

  return (
    <div
      ref={rootRef}
      data-testid="remote-desktop-viewer"
      data-background-mode={backgroundMode ? "1" : "0"}
      data-virtual-landscape={virtualLandscape ? "1" : "0"}
      data-immersive-fullscreen={effectiveFullscreen ? "1" : "0"}
      className={
        backgroundMode
          ? "overflow-hidden select-none flex flex-col"
          : "relative w-full h-[100dvh] overflow-hidden select-none flex flex-col"
      }
      style={rootStyle}
      onDragEnter={backgroundMode ? undefined : handleStageDragEnter}
      onDragOver={backgroundMode ? undefined : handleStageDragOver}
      onDragLeave={backgroundMode ? undefined : handleStageDragLeave}
      onDrop={backgroundMode ? undefined : handleStageDrop}
    >
      {/* Background PiP Header / Compact Draggable Pill */}
      {backgroundMode && (
        <div
          data-testid={pipCollapsed ? "rd-pip-pill" : "rd-pip-header"}
          onPointerDown={handlePipDragStart}
          onPointerMove={handlePipDragMove}
          onPointerUp={handlePipDragEnd}
          onPointerCancel={handlePipDragEnd}
          className={
            pipCollapsed
              ? "flex items-center gap-1.5 px-3 py-1.5 cursor-grab active:cursor-grabbing"
              : "flex items-center justify-between gap-1.5 px-2.5 py-1.5 border-b cursor-grab active:cursor-grabbing shrink-0"
          }
          style={{
            borderColor: pipCollapsed ? undefined : "rgba(255, 255, 255, 0.10)",
            touchAction: "none",
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <span
              aria-hidden="true"
              className="inline-block w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: statusDotColor }}
            />
            <span className="text-[12px] font-semibold truncate max-w-[110px]" style={{ color: "#F5F5F7" }}>
              {displayName}
            </span>
            <span
              className="text-[10px] font-medium px-1.5 py-0.5 rounded-full shrink-0"
              style={{
                backgroundColor: "rgba(255, 255, 255, 0.08)",
                color: "#D4D4D8",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {telemetry.fps !== null && connectionState === "connected"
                ? `${telemetry.fps}fps`
                : copy.pipRunningLabel}
            </span>
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            {connectionState === "connected" && (
              <>
                <button
                  type="button"
                  data-testid="rd-pip-ask-ai-btn"
                  aria-label={copy.askAiScreenAria}
                  onClick={() => {
                    void handleAskAiWithScreenshot();
                  }}
                  className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/12 cursor-pointer"
                  style={{ color: "#E5E5EA" }}
                >
                  <Icon name="sparkles" size={13} />
                </button>
                <button
                  type="button"
                  data-testid="rd-pip-mute-btn"
                  aria-label={audioEnabled ? copy.audioOff : copy.audioOn}
                  onClick={handleToggleAudio}
                  className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/12 cursor-pointer"
                  style={{ color: audioEnabled ? "var(--aurora-accent)" : "#A1A1AA" }}
                >
                  <Icon name={audioEnabled ? "volume" : "volume_off"} size={13} />
                </button>
              </>
            )}
            {!isCompactTopBar && !pipCollapsed && (
              <button
                type="button"
                data-testid="rd-pip-size-btn"
                aria-label={pipLarge ? copy.pipShrink : copy.pipEnlarge}
                onClick={() => setPipLarge((v) => !v)}
                className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/12 cursor-pointer"
                style={{ color: "#E5E5EA" }}
              >
                <Icon name={pipLarge ? "zoom_out" : "zoom_in"} size={13} />
              </button>
            )}
            <button
              type="button"
              data-testid="rd-pip-toggle-collapse-btn"
              aria-label={pipCollapsed ? copy.pipExpandPreview : copy.pipCollapsePill}
              onClick={() => setPipCollapsed((v) => !v)}
              className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/12 cursor-pointer"
              style={{ color: "#E5E5EA" }}
            >
              <Icon name={pipCollapsed ? "chevron_up" : "chevron_down"} size={13} />
            </button>
            <button
              type="button"
              data-testid="rd-pip-restore-btn"
              aria-label={copy.pipRestoreLabel}
              onClick={() => onRestoreFromBackground?.()}
              className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/12 cursor-pointer"
              style={{ color: "var(--aurora-accent)" }}
            >
              <Icon name="maximize" size={13} />
            </button>
            <button
              type="button"
              data-testid="rd-pip-close-btn"
              aria-label={copy.pipCloseDisconnect}
              onClick={() => {
                void disconnectSession(true);
                onExitSession?.();
              }}
              className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/12 cursor-pointer"
              style={{ color: "#FF6961" }}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Hidden File Input for manual file upload */}
      <input
        ref={fileInputRef}
        type="file"
        data-testid="rd-file-input"
        className="hidden"
        onChange={handleFileInputChange}
      />

      {/* Floating Apple Studio Top Toolbar (non-blocking, minimizable & edge-draggable) */}
      {!backgroundMode &&
      (connectionState === "connected" || connectionState === "connecting" || connectionState === "reconnecting") ? (
        toolbarCollapsed && connectionState === "connected" ? (
          /* Ultra-slim edge handle tucked flush to top edge: never blocks browser tabs or window controls.
             Click to expand; drag horizontally to reposition anywhere along the top edge. */
          <div
            className="absolute z-30 pointer-events-none"
            style={{
              top: virtualLandscape ? "0px" : "env(safe-area-inset-top, 0px)",
              left: `${toolbarPillX}%`,
              transform: "translateX(-50%)",
            }}
          >
            <button
              type="button"
              data-testid="rd-toolbar-pill"
              aria-label={copy.expandToolbar}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                toolbarDragRef.current = {
                  active: true,
                  pointerId: e.pointerId,
                  startClientX: e.clientX,
                  startPct: toolbarPillX,
                  moved: false,
                  suppressClickUntil: toolbarDragRef.current.suppressClickUntil,
                };
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // Ignore synthetic pointer events in tests
                }
              }}
              onPointerMove={(e) => {
                const drag = toolbarDragRef.current;
                if (!drag.active || drag.pointerId !== e.pointerId) return;
                const dx = e.clientX - drag.startClientX;
                if (!drag.moved && Math.abs(dx) < 6) return;
                drag.moved = true;
                const hostWidth = Math.max(320, rootRef.current?.clientWidth || window.innerWidth || 1280);
                const nextPct = clampToolbarPillX(drag.startPct + (dx / hostWidth) * 100);
                setToolbarPillX(nextPct);
              }}
              onPointerUp={(e) => {
                const drag = toolbarDragRef.current;
                if (!drag.active || drag.pointerId !== e.pointerId) return;
                const didMove = drag.moved;
                drag.active = false;
                drag.pointerId = null;
                drag.moved = false;
                try {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                } catch {
                  // Ignore
                }
                if (didMove) {
                  drag.suppressClickUntil = Date.now() + 260;
                  writeStoredToolbarPillX(toolbarPillX);
                }
              }}
              onPointerCancel={() => {
                toolbarDragRef.current.active = false;
                toolbarDragRef.current.pointerId = null;
                toolbarDragRef.current.moved = false;
              }}
              onClick={() => {
                if (Date.now() < toolbarDragRef.current.suppressClickUntil) {
                  return;
                }
                setToolbarCollapsed(false);
                setToolbarHovered(true);
              }}
              className="pointer-events-auto inline-flex items-center gap-1.5 h-[24px] rounded-b-xl px-2.5 text-[11px] font-medium opacity-80 hover:opacity-100 transition-opacity active:scale-[0.98] cursor-pointer select-none whitespace-nowrap"
              style={{
                backgroundColor: "rgba(24, 27, 34, 0.94)",
                ...glassBackdrop("blur(18px) saturate(160%)"),
                borderLeft: "1px solid rgba(255, 255, 255, 0.14)",
                borderRight: "1px solid rgba(255, 255, 255, 0.14)",
                borderBottom: "1px solid rgba(255, 255, 255, 0.16)",
                color: "#F5F5F7",
                boxShadow: "0 6px 18px rgba(0, 0, 0, 0.36)",
                fontVariantNumeric: "tabular-nums",
                touchAction: "none",
              }}
            >
              <span
                aria-hidden="true"
                className="inline-grid grid-cols-2 gap-[2px] opacity-45 shrink-0"
              >
                <span className="w-[2.5px] h-[2.5px] rounded-full bg-white" />
                <span className="w-[2.5px] h-[2.5px] rounded-full bg-white" />
                <span className="w-[2.5px] h-[2.5px] rounded-full bg-white" />
                <span className="w-[2.5px] h-[2.5px] rounded-full bg-white" />
              </span>
              <span
                aria-hidden="true"
                className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: statusDotColor }}
              />
              {telemetry.fps !== null ? (
                <span className="shrink-0 font-semibold">{telemetry.fps}fps</span>
              ) : (
                <span className="truncate max-w-[88px]">{displayName}</span>
              )}
              {telemetry.rttMs !== null && (
                <>
                  <span className="opacity-35">·</span>
                  <span className="shrink-0 opacity-85">{telemetry.rttMs}ms</span>
                </>
              )}
              <Icon name="chevron_down" size={11} style={{ opacity: 0.78 }} />
            </button>
          </div>
        ) : (
        <div
          className="absolute left-0 right-0 z-30 flex justify-center pointer-events-none px-2"
          style={{
            top: topBarOffset,
            paddingLeft: topSafePaddingLeft,
            paddingRight: topSafePaddingRight,
          }}
        >
          {isCompactTopBar ? (
            /* Compact Mobile Header (< 640px): zero horizontal scroll overflow down to 320px */
            <div
              data-testid="rd-toolbar-expanded"
              data-compact-mobile="1"
              className="pointer-events-auto w-full rounded-2xl px-2 py-1.5 flex items-center gap-1 overflow-hidden"
              style={{
                ...STUDIO_BAR_SURFACE,
                ...glassBackdrop("blur(24px) saturate(170%)"),
              }}
            >
              <Link
                href={safeBackHref}
                data-testid="rd-back-link"
                aria-label={backLabel}
                onClick={handleBackClick}
                className="inline-flex items-center justify-center w-8 h-8 rounded-xl shrink-0 transition-colors hover:bg-white/10"
                style={{ color: "#E5E5EA" }}
              >
                <Icon name="arrow_left" size={16} />
              </Link>

              <div className="flex flex-col min-w-0 flex-1 leading-tight">
                {canSwitchDevices ? (
                  <button
                    type="button"
                    data-testid="rd-switch-device-btn"
                    onClick={() => setActivePopover((p) => (p === "devices" ? null : "devices"))}
                    className="inline-flex items-center gap-1 min-w-0 text-left cursor-pointer"
                    style={{ color: "#F5F5F7" }}
                  >
                    <span className="text-[12.5px] font-semibold truncate">{displayName}</span>
                    <Icon name="chevron_down" size={12} />
                  </button>
                ) : (
                  <span className="text-[12.5px] font-semibold truncate" style={{ color: "#F5F5F7" }}>
                    {displayName}
                  </span>
                )}
                <button
                  type="button"
                  data-testid="rd-telemetry-badge"
                  aria-label={copy.perfHudToggleAria}
                  aria-pressed={perfHudOpen}
                  onClick={() => setPerfHudOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-[10.5px] font-medium min-w-0 overflow-hidden text-left cursor-pointer rounded hover:bg-white/10 transition-colors"
                  style={{ color: "#D4D4D8", fontVariantNumeric: "tabular-nums" }}
                >
                  <span
                    aria-hidden="true"
                    className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: statusDotColor }}
                  />
                  {isNativePipeline ? (
                    <span
                      data-testid="rd-engine-badge"
                      className="inline-flex items-center gap-0.5 rounded px-1 py-0 text-[9.5px] font-semibold shrink-0"
                      style={{
                        backgroundColor: "rgba(52, 199, 89, 0.16)",
                        color: "#4ADE80",
                        border: "1px solid rgba(52, 199, 89, 0.30)",
                      }}
                    >
                      <Icon name="zap" size={9} />
                      <span>{copy.gpuHwBadge}</span>
                    </span>
                  ) : qualityLimitationLabel ? (
                    <span
                      data-testid="rd-limitation-badge"
                      className="inline-flex items-center rounded px-1 py-0 text-[9.5px] font-semibold shrink-0"
                      style={{
                        backgroundColor: "rgba(255, 159, 10, 0.18)",
                        color: "#FBBF24",
                        border: "1px solid rgba(255, 159, 10, 0.34)",
                      }}
                    >
                      {qualityLimitationLabel}
                    </span>
                  ) : null}
                  <span className="truncate">{connectionRouteLabel}</span>
                  <span className="opacity-45 shrink-0">·</span>
                  <span className="shrink-0">{telemetry.rttMs !== null ? `${telemetry.rttMs}ms` : "--ms"}</span>
                  {telemetry.fps !== null && (
                    <>
                      <span className="opacity-45 shrink-0">·</span>
                      <span className="shrink-0">{telemetry.fps}fps</span>
                    </>
                  )}
                </button>
              </div>

              {onMinimizeToBackground && (
                <ToolbarButton
                  icon="pin"
                  ariaLabel={copy.minimizeToBgAria}
                  testId="rd-background-btn"
                  onClick={() => {
                    setActivePopover(null);
                    setFsBrowserOpen(false);
                    setToolbarCollapsed(false);
                    setPipCollapsed(isTouchDevice);
                    onMinimizeToBackground();
                  }}
                />
              )}

              {connectionState === "connected" && (
                <ToolbarButton
                  icon="sparkles"
                  ariaLabel={copy.askAiScreenAria}
                  testId="rd-ask-ai-btn"
                  onClick={() => {
                    void handleAskAiWithScreenshot();
                  }}
                />
              )}

              <ToolbarButton
                icon="rotate"
                active={isEffectiveLandscape}
                ariaLabel={copy.rotateScreen}
                testId="rd-rotate-btn"
                onClick={handleToggleOrientation}
              />

              <ToolbarButton
                icon="more"
                active={activePopover === "more"}
                ariaLabel={copy.moreActions}
                testId="rd-more-btn"
                onClick={() => setActivePopover((p) => (p === "more" ? null : "more"))}
              />

              {connectionState === "connected" && (
                <ToolbarButton
                  icon="chevron_up"
                  ariaLabel={copy.collapseToolbar}
                  testId="rd-toolbar-collapse-btn"
                  onClick={() => {
                    setActivePopover(null);
                    setToolbarHovered(false);
                    setToolbarCollapsed(true);
                  }}
                />
              )}

              <button
                type="button"
                data-testid="rd-disconnect-btn"
                aria-label={copy.disconnect}
                onClick={() => {
                  void disconnectSession(true);
                }}
                className="inline-flex items-center justify-center w-8 h-8 rounded-xl shrink-0 cursor-pointer transition-colors"
                style={{
                  backgroundColor: "rgba(255, 69, 58, 0.20)",
                  color: "#FF6961",
                  border: "1px solid rgba(255, 69, 58, 0.34)",
                }}
              >
                <Icon name="close" size={13.5} />
              </button>
            </div>
          ) : (
            /* Full Desktop / Landscape Studio Header (>= 640px) — compact, zero right-edge clipping */
            <div
              data-testid="rd-toolbar-expanded"
              onMouseEnter={() => setToolbarHovered(true)}
              onMouseLeave={() => setToolbarHovered(false)}
              className="pointer-events-auto max-w-[min(1080px,calc(100vw-24px))] rounded-2xl px-2 py-1.5 flex items-center gap-1 overflow-x-auto"
              style={{
                ...STUDIO_BAR_SURFACE,
                ...glassBackdrop("blur(24px) saturate(170%)"),
              }}
            >
              {/* Back link */}
              <Link
                href={safeBackHref}
                data-testid="rd-back-link"
                aria-label={backLabel}
                onClick={handleBackClick}
                className="inline-flex items-center justify-center w-8 h-8 rounded-xl shrink-0 transition-colors hover:bg-white/10"
                style={{ color: "#E5E5EA" }}
              >
                <Icon name="arrow_left" size={15.5} />
              </Link>

              {/* Minimize to Background PiP (front-left primary navigation action) */}
              {onMinimizeToBackground && (
                <ToolbarButton
                  icon="pin"
                  label={copy.minimizeToBg}
                  ariaLabel={copy.minimizeToBgAria}
                  testId="rd-background-btn"
                  onClick={() => {
                    setActivePopover(null);
                    setFsBrowserOpen(false);
                    setToolbarCollapsed(false);
                    setPipCollapsed(isTouchDevice);
                    onMinimizeToBackground();
                  }}
                />
              )}

              <ToolbarDivider />

              {/* Device identity (clickable switcher when >=2 devices) + streamlined telemetry chip */}
              <div className="flex items-center gap-1.5 min-w-0 shrink-0">
                {canSwitchDevices ? (
                  <button
                    type="button"
                    data-testid="rd-switch-device-btn"
                    onClick={() => setActivePopover((p) => (p === "devices" ? null : "devices"))}
                    className="inline-flex items-center gap-1 px-2 h-8 rounded-xl hover:bg-white/10 transition-colors cursor-pointer min-w-0"
                    style={{ color: "#F5F5F7" }}
                  >
                    <span className="text-[12.5px] font-semibold truncate max-w-[100px] lg:max-w-[138px]">
                      {displayName}
                    </span>
                    <Icon name="chevron_down" size={11.5} style={{ opacity: 0.72 }} />
                  </button>
                ) : (
                  <span
                    className="text-[12.5px] font-semibold truncate max-w-[100px] lg:max-w-[138px] px-1.5"
                    style={{ color: "#F5F5F7" }}
                  >
                    {displayName}
                  </span>
                )}
                <button
                  type="button"
                  data-testid="rd-telemetry-badge"
                  aria-label={copy.perfHudToggleAria}
                  aria-pressed={perfHudOpen}
                  onClick={() => setPerfHudOpen((v) => !v)}
                  className="inline-flex items-center gap-1.5 h-7 rounded-full px-2 text-[11px] font-medium shrink-0 cursor-pointer hover:bg-white/14 transition-colors"
                  style={{
                    backgroundColor: perfHudOpen ? "rgba(10, 132, 255, 0.22)" : "rgba(255, 255, 255, 0.065)",
                    border: perfHudOpen
                      ? "1px solid rgba(10, 132, 255, 0.45)"
                      : "1px solid rgba(255, 255, 255, 0.10)",
                    color: "#E5E5EA",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: statusDotColor }}
                  />
                  <span
                    data-testid="rd-engine-badge"
                    className="inline-flex items-center gap-1 rounded-full px-1.5 py-0 text-[10px] font-semibold shrink-0 max-w-[102px] overflow-hidden"
                    style={
                      isNativePipeline
                        ? {
                            backgroundColor: "rgba(52, 199, 89, 0.16)",
                            color: "#4ADE80",
                            border: "1px solid rgba(52, 199, 89, 0.30)",
                          }
                        : {
                            backgroundColor: "rgba(255, 255, 255, 0.07)",
                            color: "#D4D4D8",
                            border: "1px solid rgba(255, 255, 255, 0.10)",
                          }
                    }
                  >
                    {isNativePipeline && <Icon name="zap" size={9.5} className="shrink-0" />}
                    <span className="truncate">{engineBadgeText}</span>
                  </span>
                  {qualityLimitationLabel && (
                    <span
                      data-testid="rd-limitation-badge"
                      className="inline-flex items-center rounded-full px-1.5 py-0 text-[10px] font-semibold shrink-0"
                      style={{
                        backgroundColor: "rgba(255, 159, 10, 0.18)",
                        color: "#FBBF24",
                        border: "1px solid rgba(255, 159, 10, 0.34)",
                      }}
                    >
                      {qualityLimitationLabel}
                    </span>
                  )}
                  <span className="hidden xl:inline opacity-40">·</span>
                  <span className="hidden xl:inline">{connectionRouteLabel}</span>
                  <span className="opacity-40">·</span>
                  <span>{telemetry.rttMs !== null ? `${telemetry.rttMs}ms` : "--ms"}</span>
                  <span className="hidden sm:inline opacity-40">·</span>
                  <span className="hidden sm:inline">{telemetry.fps !== null ? `${telemetry.fps}fps` : "--fps"}</span>
                  {liveResolutionText && (
                    <>
                      <span className="hidden 2xl:inline opacity-40">·</span>
                      <span className="hidden 2xl:inline">{liveResolutionText}</span>
                    </>
                  )}
                  {bitrateCompact && (
                    <>
                      <span className="hidden 2xl:inline opacity-40">·</span>
                      <span className="hidden 2xl:inline">{bitrateCompact}</span>
                    </>
                  )}
                </button>
              </div>

              <ToolbarDivider />

              {/* Multi-display selector (only shown when > 1 display) */}
              {displays.length > 1 && (
                <ToolbarButton
                  icon="devices"
                  label={activeDisplay?.label || `${copy.displayLabel} 1`}
                  labelBreakpoint="xl"
                  active={activePopover === "display"}
                  ariaLabel={copy.displayLabel}
                  onClick={() => setActivePopover((p) => (p === "display" ? null : "display"))}
                />
              )}

              {/* Quality selector */}
              <ToolbarButton
                icon="sliders"
                label={formatQualityLabel(quality, copy)}
                labelBreakpoint="xl"
                active={activePopover === "quality"}
                ariaLabel={copy.qualityMenuAria}
                onClick={() => setActivePopover((p) => (p === "quality" ? null : "quality"))}
              />

              {/* Control vs View-Only toggle */}
              <ToolbarButton
                icon={viewOnly ? "eye" : "unlock"}
                label={viewOnly ? copy.modeViewOnly : copy.modeControl}
                labelBreakpoint="lg"
                active={viewOnly}
                ariaLabel={viewOnly ? copy.modeViewOnly : copy.modeControl}
                onClick={() => {
                  const next = !viewOnly;
                  setViewOnly(next);
                  clientRef.current?.setViewOnly(next);
                }}
              />

              {/* Fit vs 1:1 toggle */}
              <ToolbarButton
                icon={fitMode === "contain" ? "minimize" : "zoom_in"}
                active={fitMode === "actual"}
                ariaLabel={fitMode === "contain" ? copy.fitContain : copy.fitActual}
                onClick={() => {
                  setFitMode((m) => {
                    const next = m === "contain" ? "actual" : "contain";
                    writeStoredFitMode(next);
                    return next;
                  });
                  updateZoomPan(1, { x: 0, y: 0 });
                }}
              />

              {/* Audio toggle */}
              <ToolbarButton
                icon={audioEnabled ? "volume" : "volume_off"}
                active={audioEnabled}
                ariaLabel={audioEnabled ? copy.audioOff : copy.audioOn}
                testId="rd-audio-toggle-btn"
                onClick={handleToggleAudio}
              />

              <ToolbarDivider />

              {/* Clipboard menu */}
              <ToolbarButton
                icon="copy"
                active={activePopover === "clipboard"}
                ariaLabel={copy.clipboard}
                onClick={() => setActivePopover((p) => (p === "clipboard" ? null : "clipboard"))}
              />

              {/* Remote File Browser */}
              {!viewOnly && (
                <ToolbarButton
                  icon="folder"
                  label={copy.remoteFiles}
                  labelBreakpoint="2xl"
                  active={fsBrowserOpen}
                  ariaLabel={copy.remoteFiles}
                  testId="rd-remote-files-btn"
                  onClick={handleOpenFileBrowser}
                />
              )}

              {/* File transfer trigger */}
              {!viewOnly && (
                <ToolbarButton
                  icon="upload"
                  ariaLabel={copy.sendFile}
                  testId="rd-upload-file-btn"
                  onClick={handleOpenFilePicker}
                />
              )}

              {/* Shortcuts & Security menu */}
              <ToolbarButton
                icon="command"
                active={activePopover === "shortcuts"}
                ariaLabel={copy.shortcuts}
                onClick={() => setActivePopover((p) => (p === "shortcuts" ? null : "shortcuts"))}
              />

              {/* Manual keyframe refresh */}
              <ToolbarButton
                icon="refresh"
                ariaLabel={copy.refreshScreen}
                testId="rd-refresh-frame-btn"
                onClick={handleRefreshScreen}
              />

              {/* Orientation toggle in touch/mobile landscape mode */}
              {(touchBarEnabled || virtualLandscape) && (
                <ToolbarButton
                  icon="rotate"
                  label={isEffectiveLandscape ? copy.portrait : copy.landscape}
                  labelBreakpoint="xl"
                  active={virtualLandscape}
                  ariaLabel={copy.rotateScreen}
                  testId="rd-rotate-btn"
                  onClick={handleToggleOrientation}
                />
              )}

              {/* Touch control bar toggle */}
              <ToolbarButton
                icon="smartphone"
                active={touchBarEnabled}
                ariaLabel={copy.touchBarToggle}
                onClick={() => {
                  setTouchBarEnabled((v) => !v);
                  setTouchBarCollapsed(false);
                }}
              />

              {/* Capture current remote screen & send to AI Butler */}
              {connectionState === "connected" && (
                <ToolbarButton
                  icon="sparkles"
                  label={copy.askAiScreen}
                  labelBreakpoint="xl"
                  ariaLabel={copy.askAiScreenAria}
                  testId="rd-ask-ai-btn"
                  onClick={() => {
                    void handleAskAiWithScreenshot();
                  }}
                />
              )}

              <ToolbarDivider />

              {/* Fullscreen toggle */}
              <ToolbarButton
                icon={effectiveFullscreen ? "minimize" : "maximize"}
                active={effectiveFullscreen}
                ariaLabel={effectiveFullscreen ? copy.fullscreenExit : copy.fullscreenEnter}
                onClick={() => {
                  void handleToggleFullscreen();
                }}
              />

              {/* Explicit 1-click Minimize Toolbar button */}
              {connectionState === "connected" && (
                <ToolbarButton
                  icon="chevron_up"
                  ariaLabel={copy.collapseToolbar}
                  testId="rd-toolbar-collapse-btn"
                  onClick={() => {
                    setActivePopover(null);
                    setToolbarHovered(false);
                    setToolbarCollapsed(true);
                  }}
                />
              )}

              {/* Disconnect */}
              <button
                type="button"
                data-testid="rd-disconnect-btn"
                aria-label={copy.disconnect}
                onClick={() => {
                  void disconnectSession(true);
                }}
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-xl text-[12px] font-medium shrink-0 cursor-pointer transition-colors hover:brightness-110"
                style={{
                  backgroundColor: "rgba(255, 69, 58, 0.20)",
                  color: "#FF6961",
                  border: "1px solid rgba(255, 69, 58, 0.34)",
                }}
              >
                <Icon name="close" size={13} />
                <span className="hidden lg:inline whitespace-nowrap">{copy.disconnect}</span>
              </button>
            </div>
          )}
        </div>
        )
      ) : null}

      {/* Toolbar Popover Panels — Apple Control Center aesthetic (zero blur-readback over live video) */}
      {!backgroundMode && activePopover && connectionState === "connected" && (
        <div
          className="absolute left-2 right-2 z-40 flex justify-center pointer-events-none"
          style={{ top: popoverTopOffset }}
        >
          <div
            data-testid={`rd-popover-${activePopover}`}
            className="pointer-events-auto w-full max-w-[372px] max-h-[74dvh] overflow-y-auto rounded-[20px] p-3 flex flex-col gap-2.5"
            style={{
              ...STUDIO_PANEL_SURFACE,
              ...glassBackdrop("blur(24px) saturate(170%)"),
            }}
          >
            {activePopover === "devices" && (
              <>
                <PopoverHeader
                  icon="devices"
                  title={copy.switchDeviceTitle}
                  closeAria={copy.close}
                  onClose={() => setActivePopover(null)}
                />
                <PopoverSectionCard>
                  {switcherDevices.map((dev) => {
                    const targetId = dev.device_id || dev.id;
                    const devName = dev.name || targetId;
                    const isCurrent = targetId === deviceId || dev.id === deviceId;
                    const isOnline = Boolean(dev.online);
                    return (
                      <button
                        key={dev.id || targetId}
                        type="button"
                        data-testid={`rd-switch-device-option-${targetId}`}
                        disabled={!isOnline && !isCurrent}
                        onClick={() => handleSelectSwitchDevice(targetId, devName)}
                        className="w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-xl text-left cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-colors hover:bg-white/[0.07]"
                        style={{
                          backgroundColor: isCurrent ? "rgba(10, 132, 255, 0.16)" : "transparent",
                          border: isCurrent ? "1px solid rgba(10, 132, 255, 0.36)" : "1px solid transparent",
                        }}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <span
                            className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                            style={{
                              backgroundColor: isCurrent ? "rgba(10, 132, 255, 0.22)" : "rgba(255, 255, 255, 0.07)",
                              border: "1px solid rgba(255, 255, 255, 0.09)",
                            }}
                          >
                            <PlatformGlyph name={devName} size={18} />
                          </span>
                          <span className="flex flex-col min-w-0">
                            <span className="truncate text-[13px] font-semibold" style={{ color: "#F5F5F7" }}>
                              {devName}
                            </span>
                            <span className="text-[11px]" style={{ color: isCurrent ? "#60A5FA" : "#9898A3" }}>
                              {isCurrent
                                ? copy.currentDeviceBadge
                                : isOnline
                                  ? copy.onlineSwitchHint
                                  : copy.offlineDeviceBadge}
                            </span>
                          </span>
                        </span>
                        <span className="inline-flex items-center gap-1.5 shrink-0 text-[11px]">
                          {isCurrent ? (
                            <span
                              className="w-5 h-5 rounded-full flex items-center justify-center"
                              style={{ backgroundColor: "#0A84FF", color: "#FFFFFF" }}
                            >
                              <Icon name="check" size={12} />
                            </span>
                          ) : isOnline ? (
                            <span
                              aria-hidden="true"
                              className="w-2 h-2 rounded-full"
                              style={{ backgroundColor: "#34C759", boxShadow: "0 0 8px rgba(52, 199, 89, 0.55)" }}
                            />
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </PopoverSectionCard>
              </>
            )}

            {activePopover === "display" && (
              <>
                <PopoverHeader
                  icon="devices"
                  title={copy.displayLabel}
                  closeAria={copy.close}
                  onClose={() => setActivePopover(null)}
                />
                <PopoverSectionCard>
                  {displays.map((d) => {
                    const selected = d.id === activeDisplayId;
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => {
                          setActiveDisplayId(d.id);
                          writeStoredDisplayForDevice(deviceId, d.id);
                          clientRef.current?.switchDisplay(d.id);
                          setActivePopover(null);
                        }}
                        className="w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-xl text-left cursor-pointer transition-colors hover:bg-white/[0.07]"
                        style={{
                          backgroundColor: selected ? "rgba(10, 132, 255, 0.16)" : "transparent",
                          border: selected ? "1px solid rgba(10, 132, 255, 0.36)" : "1px solid transparent",
                        }}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <span
                            className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                            style={{
                              backgroundColor: selected ? "rgba(10, 132, 255, 0.22)" : "rgba(255, 255, 255, 0.07)",
                              color: selected ? "#60A5FA" : "#D4D4DC",
                            }}
                          >
                            <Icon name="devices" size={15} />
                          </span>
                          <span className="flex flex-col min-w-0">
                            <span className="inline-flex items-center gap-1.5 min-w-0">
                              <span className="truncate text-[13px] font-semibold" style={{ color: "#F5F5F7" }}>
                                {d.label}
                              </span>
                              {d.primary && (
                                <span
                                  className="text-[10px] px-1.5 py-0.5 rounded-md font-medium shrink-0"
                                  style={{ backgroundColor: "rgba(255,255,255,0.10)", color: "#D4D4DC" }}
                                >
                                  {copy.primaryBadge}
                                </span>
                              )}
                            </span>
                            <span className="text-[11px]" style={{ color: "#9898A3", fontVariantNumeric: "tabular-nums" }}>
                              {d.width}x{d.height}
                            </span>
                          </span>
                        </span>
                        {selected && (
                          <span
                            className="w-5 h-5 rounded-full flex items-center justify-center shrink-0"
                            style={{ backgroundColor: "#0A84FF", color: "#FFFFFF" }}
                          >
                            <Icon name="check" size={12} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </PopoverSectionCard>
              </>
            )}

            {activePopover === "quality" && (
              <>
                <PopoverHeader
                  icon="sliders"
                  title={copy.qualityMenuAria}
                  closeAria={copy.close}
                  onClose={() => setActivePopover(null)}
                />
                {(liveStreamSummary || nativeEngineModeLabel || nativeDecodeMs !== null) && (
                  <LiveStreamMetricsBanner
                    summary={liveStreamSummary ?? engineBadgeText}
                    fps={telemetry.fps}
                    rttMs={telemetry.rttMs}
                    engineBadge={engineBadgeText}
                    pipelineModeLabel={nativeEngineModeLabel}
                    decodeMs={nativeDecodeMs}
                    isNative={isNativePipeline}
                    limitationLabel={qualityLimitationLabel}
                  />
                )}
                <PopoverSectionCard>
                  {(["auto", "smooth", "hd", "ultra"] as RemoteDesktopQuality[]).map((q) => {
                    const selected = q === quality;
                    return (
                      <button
                        key={q}
                        type="button"
                        onClick={() => {
                          setQuality(q);
                          writeStoredRemoteQuality(q);
                          clientRef.current?.setQuality(q);
                          setActivePopover(null);
                        }}
                        className="w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-xl text-left cursor-pointer transition-colors hover:bg-white/[0.07]"
                        style={{
                          backgroundColor: selected ? "rgba(10, 132, 255, 0.16)" : "transparent",
                          border: selected ? "1px solid rgba(10, 132, 255, 0.36)" : "1px solid transparent",
                        }}
                      >
                        <span className="flex flex-col min-w-0">
                          <span className="text-[12.5px] font-semibold" style={{ color: selected ? "#FFFFFF" : "#F5F5F7" }}>
                            {formatQualityLabel(q, copy)}
                          </span>
                          <span className="text-[11px] leading-snug" style={{ color: selected ? "#93C5FD" : "#9898A3" }}>
                            {formatQualityDesc(q, copy)}
                          </span>
                        </span>
                        {selected && (
                          <span
                            className="w-5 h-5 rounded-full flex items-center justify-center shrink-0"
                            style={{ backgroundColor: "#0A84FF", color: "#FFFFFF" }}
                          >
                            <Icon name="check" size={12} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </PopoverSectionCard>
                <CodecModeToggleSection
                  title={copy.codecModeTitle}
                  sharpLabel={copy.codecSharpLabel}
                  compatLabel={copy.codecCompatLabel}
                  value={codecPreference}
                  onChange={handleSelectCodecPreference}
                />
                <SharpnessToggleSection
                  title={copy.sharpnessTitle}
                  offLabel={copy.sharpnessOff}
                  standardLabel={copy.sharpnessStandard}
                  crispLabel={copy.sharpnessCrisp}
                  value={sharpnessPreset}
                  onChange={handleSelectSharpness}
                />
              </>
            )}

            {activePopover === "clipboard" && (
              <>
                <PopoverHeader
                  icon="copy"
                  title={copy.clipboard}
                  closeAria={copy.close}
                  onClose={() => setActivePopover(null)}
                />
                <PopoverSectionCard>
                  <PopoverToggleRow
                    icon="repeat"
                    label={copy.autoClipboardSync}
                    checked={clipboardSyncEnabled && !viewOnly}
                    disabled={viewOnly}
                    testId="rd-auto-clipboard-toggle"
                    onClick={handleToggleAutoClipboard}
                  />
                </PopoverSectionCard>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    data-testid="rd-push-clipboard-btn"
                    disabled={viewOnly}
                    onClick={() => {
                      void handlePushClipboard();
                    }}
                    className="flex flex-col items-start gap-1.5 p-2.5 rounded-xl text-left transition-colors hover:bg-white/[0.10] disabled:opacity-40 cursor-pointer"
                    style={{
                      backgroundColor: "rgba(255, 255, 255, 0.055)",
                      border: "1px solid rgba(255, 255, 255, 0.09)",
                      color: "#F5F5F7",
                    }}
                  >
                    <span
                      className="w-7 h-7 rounded-lg flex items-center justify-center"
                      style={{ backgroundColor: "rgba(10, 132, 255, 0.18)", color: "#60A5FA" }}
                    >
                      <Icon name="upload" size={14} />
                    </span>
                    <span className="text-[12px] font-medium leading-snug">{copy.pushClipboard}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handlePullClipboard}
                    className="flex flex-col items-start gap-1.5 p-2.5 rounded-xl text-left transition-colors hover:bg-white/[0.10] cursor-pointer"
                    style={{
                      backgroundColor: "rgba(255, 255, 255, 0.055)",
                      border: "1px solid rgba(255, 255, 255, 0.09)",
                      color: "#F5F5F7",
                    }}
                  >
                    <span
                      className="w-7 h-7 rounded-lg flex items-center justify-center"
                      style={{ backgroundColor: "rgba(52, 199, 89, 0.16)", color: "#4ADE80" }}
                    >
                      <Icon name="download" size={14} />
                    </span>
                    <span className="text-[12px] font-medium leading-snug">{copy.pullClipboard}</span>
                  </button>
                </div>
                {pulledClipboard && (
                  <div
                    className="p-2.5 rounded-xl flex flex-col gap-2"
                    style={{
                      backgroundColor: "rgba(0, 0, 0, 0.24)",
                      border: "1px solid rgba(255, 255, 255, 0.10)",
                    }}
                  >
                    <div className="text-[11.5px] font-mono break-all max-h-24 overflow-y-auto" style={{ color: "#E5E5EA" }}>
                      {pulledClipboard}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void handleCopyPulledLocally();
                      }}
                      className="self-end inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer transition-colors hover:brightness-110"
                      style={{
                        backgroundColor: "#0A84FF",
                        color: "#FFFFFF",
                      }}
                    >
                      <Icon name="copy" size={12} />
                      <span>{copy.copyPulled}</span>
                    </button>
                  </div>
                )}
                {pulledClipboardImage && (
                  <div
                    data-testid="rd-pulled-clipboard-image"
                    className="p-2.5 rounded-xl flex flex-col gap-2"
                    style={{
                      backgroundColor: "rgba(0, 0, 0, 0.24)",
                      border: "1px solid rgba(255, 255, 255, 0.10)",
                    }}
                  >
                    <img
                      src={pulledClipboardImage.dataUrl}
                      alt={copy.clipboardImagePreviewAlt}
                      className="max-h-32 w-auto max-w-full rounded-lg object-contain mx-auto"
                      style={{ backgroundColor: "rgba(0,0,0,0.35)" }}
                    />
                    <button
                      type="button"
                      data-testid="rd-copy-pulled-image-btn"
                      onClick={() => {
                        void handleCopyPulledImageLocally();
                      }}
                      className="self-end inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer transition-colors hover:brightness-110"
                      style={{
                        backgroundColor: "#0A84FF",
                        color: "#FFFFFF",
                      }}
                    >
                      <Icon name="image" size={12} />
                      <span>{copy.copyPulledImage}</span>
                    </button>
                  </div>
                )}
              </>
            )}

            {activePopover === "shortcuts" && (
              <>
                <PopoverHeader
                  icon="command"
                  title={copy.shortcuts}
                  closeAria={copy.close}
                  onClose={() => setActivePopover(null)}
                />
                <div className="grid grid-cols-2 gap-1.5">
                  {shortcutsList.map((sc) => (
                    <button
                      key={sc.id}
                      type="button"
                      disabled={viewOnly}
                      onClick={() => {
                        clientRef.current?.sendShortcut(sc.keys);
                        setActivePopover(null);
                      }}
                      className="px-2.5 py-2 rounded-xl text-[12px] font-mono font-medium text-center transition-colors hover:bg-white/[0.14] active:scale-[0.98] disabled:opacity-40 cursor-pointer"
                      style={{
                        backgroundColor: "rgba(255, 255, 255, 0.08)",
                        border: "1px solid rgba(255,255,255,0.12)",
                        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.12), inset 0 -1px 0 rgba(0,0,0,0.40)",
                        color: "#F5F5F7",
                      }}
                    >
                      {sc.label}
                    </button>
                  ))}
                </div>
                <PopoverSectionCard title={copy.inputAndCursorSection}>
                  <PopoverToggleRow
                    icon="command"
                    label={copy.swapCmdCtrl}
                    checked={swapCmdCtrl}
                    disabled={viewOnly}
                    testId="rd-swap-cmd-ctrl-toggle"
                    onClick={handleToggleSwapCmdCtrl}
                  />
                  <div className="h-px mx-2" style={{ backgroundColor: "rgba(255,255,255,0.07)" }} />
                  <PopoverToggleRow
                    icon="target"
                    label={copy.showLocalCursor}
                    checked={showLocalCursor}
                    disabled={viewOnly}
                    testId="rd-local-cursor-toggle"
                    onClick={handleToggleLocalCursor}
                  />
                </PopoverSectionCard>
                <PopoverSectionCard title={copy.securitySection}>
                  <div className="grid grid-cols-2 gap-1.5 p-1">
                    <CompactActionTile
                      icon="sun"
                      label={copy.wakeDisplay}
                      onClick={() => {
                        clientRef.current?.wakeDisplay();
                        showToast("info", copy.wakeSent);
                        setActivePopover(null);
                      }}
                    />
                    <CompactActionTile
                      icon="refresh"
                      label={copy.refreshScreen}
                      onClick={handleRefreshScreen}
                    />
                    <CompactActionTile
                      icon="camera"
                      label={copy.saveScreenshot}
                      testId="rd-save-screenshot-btn"
                      onClick={() => {
                        void handleSaveScreenshot();
                      }}
                    />
                    <CompactActionTile
                      icon="lock"
                      label={copy.lockScreen}
                      disabled={viewOnly}
                      testId="rd-lock-screen-btn"
                      onClick={handleLockScreen}
                    />
                  </div>
                  <div className="h-px mx-2 my-0.5" style={{ backgroundColor: "rgba(255,255,255,0.07)" }} />
                  <PopoverToggleRow
                    icon="lock"
                    label={copy.autoLockOnDisconnect}
                    checked={autoLockEnabled}
                    disabled={viewOnly}
                    testId="rd-auto-lock-toggle"
                    onClick={handleToggleAutoLock}
                  />
                  <div className="h-px mx-2" style={{ backgroundColor: "rgba(255,255,255,0.07)" }} />
                  <PopoverToggleRow
                    icon="moon"
                    label={copy.privacyScreen}
                    checked={privacyScreenEnabled}
                    disabled={viewOnly}
                    testId="rd-privacy-screen-toggle"
                    onClick={handleTogglePrivacyScreen}
                  />
                </PopoverSectionCard>
              </>
            )}

            {activePopover === "more" && (
              <>
                <PopoverHeader
                  icon="sliders"
                  title={copy.moreActions}
                  closeAria={copy.close}
                  onClose={() => setActivePopover(null)}
                />
                {displays.length > 1 && (
                  <PopoverSectionCard title={copy.displayLabel}>
                    {displays.map((d) => {
                      const selected = d.id === activeDisplayId;
                      return (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => {
                            setActiveDisplayId(d.id);
                            clientRef.current?.switchDisplay(d.id);
                            setActivePopover(null);
                          }}
                          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-left text-[12px] cursor-pointer transition-colors hover:bg-white/[0.07]"
                          style={{
                            backgroundColor: selected ? "rgba(10, 132, 255, 0.16)" : "transparent",
                            color: selected ? "#FFFFFF" : "#F5F5F7",
                            border: selected ? "1px solid rgba(10, 132, 255, 0.36)" : "1px solid transparent",
                          }}
                        >
                          <span className="truncate font-medium">{d.label}</span>
                          <span className="text-[10.5px] shrink-0" style={{ color: "#9898A3", fontVariantNumeric: "tabular-nums" }}>
                            {d.width}x{d.height}
                          </span>
                        </button>
                      );
                    })}
                  </PopoverSectionCard>
                )}

                {(liveStreamSummary || nativeEngineModeLabel || nativeDecodeMs !== null) && (
                  <LiveStreamMetricsBanner
                    summary={liveStreamSummary ?? engineBadgeText}
                    fps={telemetry.fps}
                    rttMs={telemetry.rttMs}
                    engineBadge={engineBadgeText}
                    pipelineModeLabel={nativeEngineModeLabel}
                    decodeMs={nativeDecodeMs}
                    isNative={isNativePipeline}
                    limitationLabel={qualityLimitationLabel}
                  />
                )}

                <PopoverSectionCard title={copy.qualityMenuAria}>
                  <div className="grid grid-cols-2 gap-1.5 p-1">
                    {(["auto", "smooth", "hd", "ultra"] as RemoteDesktopQuality[]).map((q) => {
                      const selected = q === quality;
                      return (
                        <button
                          key={q}
                          type="button"
                          onClick={() => {
                            setQuality(q);
                            writeStoredRemoteQuality(q);
                            clientRef.current?.setQuality(q);
                          }}
                          className="px-2.5 py-2 rounded-xl text-[12px] font-medium text-center cursor-pointer transition-colors"
                          style={{
                            backgroundColor: selected ? "#0A84FF" : "rgba(255, 255, 255, 0.06)",
                            color: selected ? "#FFFFFF" : "#E5E5EA",
                            border: selected
                              ? "1px solid rgba(255, 255, 255, 0.22)"
                              : "1px solid rgba(255, 255, 255, 0.08)",
                          }}
                        >
                          {formatQualityLabel(q, copy)}
                        </button>
                      );
                    })}
                  </div>
                </PopoverSectionCard>
                <CodecModeToggleSection
                  title={copy.codecModeTitle}
                  sharpLabel={copy.codecSharpLabel}
                  compatLabel={copy.codecCompatLabel}
                  value={codecPreference}
                  onChange={handleSelectCodecPreference}
                />
                <SharpnessToggleSection
                  title={copy.sharpnessTitle}
                  offLabel={copy.sharpnessOff}
                  standardLabel={copy.sharpnessStandard}
                  crispLabel={copy.sharpnessCrisp}
                  value={sharpnessPreset}
                  onChange={handleSelectSharpness}
                />

                <PopoverSectionCard title={copy.quickControlsSection}>
                  <div className="grid grid-cols-2 gap-1.5 p-1">
                    <CompactActionTile
                      icon={viewOnly ? "eye" : "unlock"}
                      label={viewOnly ? copy.modeViewOnly : copy.modeControl}
                      active={viewOnly}
                      onClick={() => {
                        const next = !viewOnly;
                        setViewOnly(next);
                        clientRef.current?.setViewOnly(next);
                      }}
                    />
                    <CompactActionTile
                      icon={fitMode === "contain" ? "minimize" : "zoom_in"}
                      label={fitMode === "contain" ? copy.fitContain : copy.fitActual}
                      active={fitMode === "actual"}
                      onClick={() => {
                        setFitMode((m) => {
                          const next = m === "contain" ? "actual" : "contain";
                          writeStoredFitMode(next);
                          return next;
                        });
                        updateZoomPan(1, { x: 0, y: 0 });
                      }}
                    />
                    <CompactActionTile
                      icon={audioEnabled ? "volume" : "volume_off"}
                      label={audioEnabled ? copy.audioOff : copy.audioOn}
                      active={audioEnabled}
                      testId="rd-audio-toggle-btn"
                      onClick={handleToggleAudio}
                    />
                    <CompactActionTile
                      icon="folder"
                      label={copy.remoteFiles}
                      active={fsBrowserOpen}
                      disabled={viewOnly}
                      testId="rd-remote-files-btn"
                      onClick={handleOpenFileBrowser}
                    />
                    <CompactActionTile
                      icon="upload"
                      label={copy.sendFile}
                      disabled={viewOnly}
                      testId="rd-upload-file-btn"
                      onClick={handleOpenFilePicker}
                    />
                    <CompactActionTile
                      icon="smartphone"
                      label={copy.touchBarToggle}
                      active={touchBarEnabled}
                      onClick={() => {
                        setTouchBarEnabled((v) => !v);
                        setTouchBarCollapsed(false);
                      }}
                    />
                    <CompactActionTile
                      icon="camera"
                      label={copy.saveScreenshot}
                      testId="rd-save-screenshot-btn"
                      onClick={() => {
                        void handleSaveScreenshot();
                      }}
                    />
                    <CompactActionTile
                      icon={effectiveFullscreen ? "minimize" : "maximize"}
                      label={effectiveFullscreen ? copy.fullscreenExit : copy.fullscreenEnter}
                      active={effectiveFullscreen}
                      onClick={() => {
                        setActivePopover(null);
                        void handleToggleFullscreen();
                      }}
                    />
                  </div>
                </PopoverSectionCard>

                <PopoverSectionCard title={copy.clipboard}>
                  <PopoverToggleRow
                    icon="repeat"
                    label={copy.autoClipboardSync}
                    checked={clipboardSyncEnabled && !viewOnly}
                    disabled={viewOnly}
                    testId="rd-auto-clipboard-toggle"
                    onClick={handleToggleAutoClipboard}
                  />
                  <div className="grid grid-cols-2 gap-1.5 p-1">
                    <CompactActionTile
                      icon="upload"
                      label={copy.pushClipboard}
                      disabled={viewOnly}
                      testId="rd-push-clipboard-btn"
                      onClick={() => {
                        void handlePushClipboard();
                      }}
                    />
                    <CompactActionTile
                      icon="download"
                      label={copy.pullClipboard}
                      onClick={handlePullClipboard}
                    />
                  </div>
                  {pulledClipboardImage && (
                    <div
                      data-testid="rd-pulled-clipboard-image"
                      className="m-1 p-2 rounded-xl flex flex-col gap-1.5"
                      style={{ backgroundColor: "rgba(0,0,0,0.24)", border: "1px solid rgba(255,255,255,0.10)" }}
                    >
                      <img
                        src={pulledClipboardImage.dataUrl}
                        alt={copy.clipboardImagePreviewAlt}
                        className="max-h-24 w-auto max-w-full rounded-lg object-contain mx-auto"
                        style={{ backgroundColor: "rgba(0,0,0,0.35)" }}
                      />
                      <button
                        type="button"
                        data-testid="rd-copy-pulled-image-btn"
                        onClick={() => {
                          void handleCopyPulledImageLocally();
                        }}
                        className="self-end inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer"
                        style={{
                          backgroundColor: "#0A84FF",
                          color: "#FFFFFF",
                        }}
                      >
                        <Icon name="image" size={12} />
                        <span>{copy.copyPulledImage}</span>
                      </button>
                    </div>
                  )}
                </PopoverSectionCard>

                <PopoverSectionCard title={copy.shortcuts}>
                  <div className="grid grid-cols-2 gap-1.5 p-1">
                    {shortcutsList.map((sc) => (
                      <button
                        key={sc.id}
                        type="button"
                        disabled={viewOnly}
                        onClick={() => {
                          clientRef.current?.sendShortcut(sc.keys);
                          setActivePopover(null);
                        }}
                        className="px-2 py-1.5 rounded-xl text-[11.5px] font-mono font-medium text-center hover:bg-white/[0.14] disabled:opacity-40 cursor-pointer transition-colors"
                        style={{
                          backgroundColor: "rgba(255, 255, 255, 0.08)",
                          border: "1px solid rgba(255,255,255,0.12)",
                          boxShadow: "inset 0 1px 0 rgba(255,255,255,0.10), inset 0 -1px 0 rgba(0,0,0,0.35)",
                          color: "#F5F5F7",
                        }}
                      >
                        {sc.label}
                      </button>
                    ))}
                  </div>
                  <PopoverToggleRow
                    icon="command"
                    label={copy.swapCmdCtrl}
                    checked={swapCmdCtrl}
                    disabled={viewOnly}
                    testId="rd-swap-cmd-ctrl-toggle"
                    onClick={handleToggleSwapCmdCtrl}
                  />
                </PopoverSectionCard>

                <PopoverSectionCard title={copy.securitySection}>
                  <div className="grid grid-cols-2 gap-1.5 p-1">
                    <CompactActionTile
                      icon="sun"
                      label={copy.wakeDisplay}
                      onClick={() => {
                        clientRef.current?.wakeDisplay();
                        showToast("info", copy.wakeSent);
                        setActivePopover(null);
                      }}
                    />
                    <CompactActionTile
                      icon="refresh"
                      label={copy.refreshScreen}
                      testId="rd-refresh-frame-btn"
                      onClick={handleRefreshScreen}
                    />
                    <CompactActionTile
                      icon="lock"
                      label={copy.lockScreen}
                      disabled={viewOnly}
                      testId="rd-lock-screen-btn"
                      onClick={handleLockScreen}
                    />
                    <CompactActionTile
                      icon="lock"
                      label={copy.autoLockOnDisconnect}
                      active={autoLockEnabled}
                      disabled={viewOnly}
                      testId="rd-auto-lock-toggle"
                      onClick={handleToggleAutoLock}
                    />
                  </div>
                  <div className="h-px mx-2 my-0.5" style={{ backgroundColor: "rgba(255,255,255,0.07)" }} />
                  <PopoverToggleRow
                    icon="moon"
                    label={copy.privacyScreen}
                    checked={privacyScreenEnabled}
                    disabled={viewOnly}
                    testId="rd-privacy-screen-toggle"
                    onClick={handleTogglePrivacyScreen}
                  />
                  <div className="h-px mx-2" style={{ backgroundColor: "rgba(255,255,255,0.07)" }} />
                  <PopoverToggleRow
                    icon="target"
                    label={copy.showLocalCursor}
                    checked={showLocalCursor}
                    disabled={viewOnly}
                    testId="rd-local-cursor-toggle"
                    onClick={handleToggleLocalCursor}
                  />
                </PopoverSectionCard>
              </>
            )}
          </div>
        </div>
      )}

      {/* Subtle status badges (file transfer / toast / dragging / zoom reset) */}
      <div
        className="absolute right-3 z-30 flex flex-col items-end gap-2 pointer-events-none max-w-[calc(100%-24px)]"
        style={{
          bottom:
            touchBarEnabled && connectionState === "connected"
              ? `calc(${virtualLandscape ? 0 : keyboardInsetPx}px + 86px + env(safe-area-inset-bottom, 0px))`
              : "calc(16px + env(safe-area-inset-bottom, 0px))",
        }}
      >
        {fileTransfer && connectionState === "connected" && (
          <div
            data-testid="rd-file-transfer-pill"
            className="pointer-events-auto rounded-2xl px-3.5 py-2.5 text-[12px] flex items-center gap-2.5 max-w-[300px]"
            style={{
              ...STUDIO_PANEL_SURFACE,
              ...glassBackdrop("blur(20px) saturate(160%)"),
            }}
          >
            <Icon
              name={
                fileTransfer.status === "done"
                  ? "check_circle"
                  : fileTransfer.direction === "download"
                    ? "download"
                    : "upload"
              }
              size={14}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2 text-[11.5px] font-medium">
                <span className="truncate">{fileTransfer.name}</span>
                <span className="shrink-0 font-mono" style={{ color: "#D4D4D8" }}>
                  {transferPercent}%
                </span>
              </div>
              <div className="mt-1 h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: "rgba(255,255,255,0.12)" }}>
                <div
                  className="h-full rounded-full transition-[width] duration-150"
                  style={{
                    width: `${transferPercent}%`,
                    backgroundColor:
                      fileTransfer.status === "done"
                        ? "var(--aurora-success)"
                        : fileTransfer.status === "error"
                          ? "var(--aurora-danger)"
                          : "var(--aurora-accent)",
                  }}
                />
              </div>
            </div>
            {fileTransfer.status === "active" && (
              <button
                type="button"
                data-testid="rd-file-cancel-btn"
                onClick={() => fileTransfer.cancel()}
                className="px-2 py-0.5 rounded-lg text-[11px] font-medium cursor-pointer shrink-0"
                style={{
                  backgroundColor: "rgba(255, 255, 255, 0.10)",
                  color: "#F5F5F7",
                }}
              >
                {copy.cancelTransfer}
              </button>
            )}
          </div>
        )}

        {privacyScreenEnabled && connectionState === "connected" && (
          <div
            data-testid="rd-privacy-screen-badge"
            className="pointer-events-auto rounded-full px-3 py-1 text-[11.5px] font-medium flex items-center gap-1.5"
            style={{
              backgroundColor: "rgba(24, 27, 33, 0.92)",
              border: "1px solid var(--aurora-accent-border)",
              color: "var(--aurora-accent)",
              boxShadow: "0 8px 24px rgba(0, 0, 0, 0.42)",
            }}
          >
            <Icon name="moon" size={12} />
            <span>{copy.privacyScreenActiveBadge}</span>
          </div>
        )}

        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto rounded-full px-3.5 py-1.5 text-[12px] font-medium flex items-center gap-2 max-w-full"
            style={{
              backgroundColor: "rgba(24, 27, 33, 0.92)",
              border: `1px solid ${
                toast.level === "error"
                  ? "var(--aurora-danger)"
                  : toast.level === "warn"
                    ? "var(--aurora-warn)"
                    : "rgba(255,255,255,0.16)"
              }`,
              color: "#F5F5F7",
              boxShadow: "0 8px 24px rgba(0, 0, 0, 0.42)",
            }}
          >
            <span
              aria-hidden="true"
              className="w-2 h-2 rounded-full shrink-0"
              style={{
                backgroundColor:
                  toast.level === "error"
                    ? "var(--aurora-danger)"
                    : toast.level === "warn"
                      ? "var(--aurora-warn)"
                      : "var(--aurora-success)",
              }}
            />
            <span className="truncate">{toast.text}</span>
          </div>
        )}

        {isTrackpadDragging && connectionState === "connected" && (
          <div
            className="rounded-full px-3 py-1 text-[11.5px] font-medium"
            style={{
              backgroundColor: "var(--aurora-accent-soft)",
              border: "1px solid var(--aurora-accent-border)",
              color: "var(--aurora-accent)",
            }}
          >
            {copy.draggingBadge}
          </div>
        )}

        {zoomScale > 1.05 && connectionState === "connected" && (
          <button
            type="button"
            onClick={() => updateZoomPan(1, { x: 0, y: 0 })}
            className="pointer-events-auto rounded-full px-3 py-1 text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer"
            style={{
              backgroundColor: "rgba(24, 27, 33, 0.90)",
              border: "1px solid rgba(255, 255, 255, 0.16)",
              color: "#F5F5F7",
            }}
          >
            <Icon name="zoom_out" size={12} />
            <span>{zoomScale.toFixed(1)}x</span>
            <span className="opacity-50">·</span>
            <span>{copy.resetZoom}</span>
          </button>
        )}
      </div>

      {/* Remote File Browser Apple Studio Modal/Sheet */}
      {fsBrowserOpen && connectionState === "connected" && !viewOnly && (
        <div
          className="absolute inset-0 z-40 flex items-center justify-center p-2 sm:p-4"
          style={{
            backgroundColor: "rgba(9, 11, 16, 0.72)",
            ...glassBackdrop("blur(10px)"),
            paddingTop: "calc(12px + env(safe-area-inset-top, 0px))",
            paddingBottom: "calc(12px + env(safe-area-inset-bottom, 0px))",
          }}
          onClick={() => setFsBrowserOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setFsBrowserOpen(false);
            }
          }}
        >
          <div
            data-testid="rd-file-browser"
            role="dialog"
            aria-modal="true"
            aria-label={copy.remoteFiles}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[640px] max-h-[82dvh] rounded-[22px] flex flex-col overflow-hidden"
            style={{
              ...STUDIO_PANEL_SURFACE,
              ...glassBackdrop("blur(24px) saturate(170%)"),
            }}
          >
            {/* Header */}
            <div
              className="flex items-center justify-between gap-2 px-4 py-3 border-b"
              style={{ borderColor: "rgba(255, 255, 255, 0.09)" }}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                  style={{ backgroundColor: "rgba(10, 132, 255, 0.18)", color: "#60A5FA" }}
                >
                  <Icon name="folder" size={15} />
                </span>
                <span className="text-[14px] font-semibold truncate">{copy.remoteFiles}</span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="rd-fs-upload-here-btn"
                  disabled={viewOnly}
                  onClick={handleUploadToCurrentRemoteDir}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl text-[12px] font-medium cursor-pointer disabled:opacity-40 transition-colors hover:brightness-110"
                  style={{
                    backgroundColor: "#0A84FF",
                    color: "#FFFFFF",
                  }}
                >
                  <Icon name="upload" size={13} />
                  <span>{copy.fsUploadHere}</span>
                </button>
                <button
                  type="button"
                  data-testid="rd-fs-close-btn"
                  aria-label={copy.close}
                  onClick={() => setFsBrowserOpen(false)}
                  className="inline-flex items-center justify-center w-8 h-8 rounded-xl cursor-pointer transition-colors hover:bg-white/10"
                  style={{ color: "#A1A1AA" }}
                >
                  <Icon name="close" size={15} />
                </button>
              </div>
            </div>

            {/* Quick Root Pills */}
            {fsRoots.length > 0 && (
              <div
                className="flex items-center gap-1.5 flex-wrap px-3.5 py-2 border-b"
                style={{ borderColor: "rgba(255, 255, 255, 0.08)" }}
              >
                {fsRoots.map((root) => {
                  const active = fsCurrentPath === root.path;
                  return (
                    <button
                      key={root.path}
                      type="button"
                      data-testid="rd-fs-root-pill"
                      onClick={() => {
                        setFsSearch("");
                        void loadRemoteDirectory(root.path);
                      }}
                      className="px-2.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer transition-colors"
                      style={{
                        backgroundColor: active ? "var(--aurora-accent-soft)" : "rgba(255, 255, 255, 0.07)",
                        color: active ? "var(--aurora-accent)" : "#E5E5EA",
                        border: active
                          ? "1px solid var(--aurora-accent-border)"
                          : "1px solid rgba(255, 255, 255, 0.10)",
                      }}
                    >
                      {formatFsRootLabel(root.label, copy)}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Path Navigation + Search */}
            <div
              className="flex flex-col gap-2 px-3.5 py-2.5 border-b"
              style={{ borderColor: "rgba(255, 255, 255, 0.08)" }}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <button
                  type="button"
                  data-testid="rd-fs-up-btn"
                  disabled={!fsParentPath || fsLoading}
                  onClick={() => {
                    if (!fsParentPath) return;
                    setFsSearch("");
                    void loadRemoteDirectory(fsParentPath);
                  }}
                  className="inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11.5px] font-medium shrink-0 cursor-pointer disabled:opacity-35"
                  style={{
                    backgroundColor: "rgba(255, 255, 255, 0.07)",
                    border: "1px solid rgba(255, 255, 255, 0.10)",
                    color: "#E5E5EA",
                  }}
                >
                  <Icon name="arrow_up" size={12} />
                  <span>{copy.fsParentDir}</span>
                </button>
                <button
                  type="button"
                  data-testid="rd-fs-refresh-btn"
                  aria-label={copy.fsRefresh}
                  disabled={fsLoading}
                  onClick={() => {
                    void loadRemoteDirectory(fsCurrentPath || undefined);
                  }}
                  className="inline-flex items-center justify-center w-7 h-7 rounded-lg shrink-0 cursor-pointer disabled:opacity-35 hover:bg-white/10"
                  style={{
                    backgroundColor: "rgba(255, 255, 255, 0.07)",
                    border: "1px solid rgba(255, 255, 255, 0.10)",
                    color: "#E5E5EA",
                  }}
                >
                  <Icon name="refresh" size={12} />
                </button>
                <div
                  data-testid="rd-fs-current-path"
                  className="min-w-0 flex-1 truncate text-[11.5px] font-mono px-2 py-1 rounded-lg"
                  style={{
                    backgroundColor: "rgba(255, 255, 255, 0.05)",
                    color: "#D4D4D8",
                  }}
                >
                  {fsCurrentPath || "/"}
                </div>
              </div>

              <div
                className="flex items-center gap-2 px-2.5 h-8 rounded-xl"
                style={{
                  backgroundColor: "rgba(255, 255, 255, 0.06)",
                  border: "1px solid rgba(255, 255, 255, 0.10)",
                }}
              >
                <Icon name="search" size={13} style={{ color: "#A1A1AA" }} />
                <input
                  type="text"
                  value={fsSearch}
                  data-testid="rd-fs-search-input"
                  placeholder={copy.fsSearchPlaceholder}
                  onChange={(e) => setFsSearch(e.target.value)}
                  className="flex-1 min-w-0 bg-transparent text-[16px] sm:text-[12.5px] outline-none"
                  style={{ color: "#F5F5F7" }}
                />
                {fsSearch && (
                  <button
                    type="button"
                    aria-label={copy.close}
                    onClick={() => setFsSearch("")}
                    className="inline-flex items-center justify-center w-5 h-5 rounded cursor-pointer"
                    style={{ color: "#A1A1AA" }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                )}
              </div>
            </div>

            {/* Directory Entries */}
            <div className="flex-1 min-h-[180px] overflow-y-auto px-2 py-1.5">
              {fsLoading ? (
                <div className="py-10 flex flex-col items-center gap-2.5 text-[12.5px]" style={{ color: "#A1A1AA" }}>
                  <div
                    className="w-6 h-6 rounded-full border-2 animate-spin"
                    style={{
                      borderColor: "rgba(255, 255, 255, 0.16)",
                      borderTopColor: "var(--aurora-accent)",
                    }}
                  />
                  <span>{copy.fsLoading}</span>
                </div>
              ) : fsError ? (
                <div className="py-8 px-4 flex flex-col items-center gap-2.5 text-center">
                  <Icon name="alert_circle" size={20} style={{ color: "var(--aurora-warn)" }} />
                  <div className="text-[12.5px]" style={{ color: "#E5E5EA" }}>
                    {fsError}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void loadRemoteDirectory(fsCurrentPath || undefined);
                    }}
                    className="px-3 py-1 rounded-lg text-[12px] font-medium cursor-pointer"
                    style={{
                      backgroundColor: "rgba(255, 255, 255, 0.10)",
                      color: "#F5F5F7",
                    }}
                  >
                    {copy.fsRefresh}
                  </button>
                </div>
              ) : visibleFsEntries.length === 0 ? (
                <div className="py-10 text-center text-[12.5px]" style={{ color: "#A1A1AA" }}>
                  {fsEntries.length > 0 ? copy.fsNoMatches : copy.fsEmpty}
                </div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {visibleFsEntries.map((entry) =>
                    entry.isDir ? (
                      <button
                        key={entry.path}
                        type="button"
                        data-testid="rd-fs-folder-row"
                        onClick={() => {
                          setFsSearch("");
                          void loadRemoteDirectory(entry.path);
                        }}
                        className="w-full min-w-0 flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-left hover:bg-white/10 cursor-pointer transition-colors"
                        style={{ color: "#F5F5F7" }}
                      >
                        <span className="flex items-center gap-2.5 min-w-0 flex-1">
                          <Icon name="folder" size={15} style={{ color: "var(--aurora-accent)" }} />
                          <span className="text-[13px] font-medium truncate">{entry.name}</span>
                        </span>
                        <Icon name="chevron_right" size={14} style={{ color: "#71717A" }} />
                      </button>
                    ) : (
                      <div
                        key={entry.path}
                        data-testid="rd-fs-file-row"
                        className="w-full min-w-0 flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl hover:bg-white/5"
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <Icon name="file_text" size={15} style={{ color: "#A1A1AA" }} />
                          <div className="min-w-0 flex-1">
                            <div className="text-[12.5px] font-medium truncate" style={{ color: "#F5F5F7" }}>
                              {entry.name}
                            </div>
                            <div className="text-[11px] font-mono" style={{ color: "#A1A1AA" }}>
                              {formatFileSize(entry.size)}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          data-testid="rd-fs-download-btn"
                          onClick={() => handleDownloadRemoteFile(entry)}
                          className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[11.5px] font-medium shrink-0 cursor-pointer hover:bg-white/15"
                          style={{
                            backgroundColor: "rgba(255, 255, 255, 0.08)",
                            border: "1px solid rgba(255, 255, 255, 0.12)",
                            color: "#F5F5F7",
                          }}
                        >
                          <Icon name="download" size={12} />
                          <span>{copy.fsDownload}</span>
                        </button>
                      </div>
                    ),
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Drag-and-Drop File Transfer Glass Overlay */}
      {isFileDragActive && connectionState === "connected" && !viewOnly && (
        <div
          data-testid="rd-file-drop-overlay"
          className="absolute inset-0 z-40 flex items-center justify-center p-6 pointer-events-none"
          style={{
            backgroundColor: "rgba(11, 13, 16, 0.68)",
            backdropFilter: "blur(8px)",
            WebkitBackdropFilter: "blur(8px)",
          }}
        >
          <div
            className="rounded-3xl px-8 py-7 text-center max-w-[360px] w-full flex flex-col items-center gap-2.5"
            style={{
              backgroundColor: "rgba(24, 27, 33, 0.92)",
              border: "1.5px dashed var(--aurora-accent)",
              color: "#F5F5F7",
              boxShadow: "0 20px 56px rgba(0, 0, 0, 0.55)",
            }}
          >
            <div
              className="w-12 h-12 rounded-2xl flex items-center justify-center"
              style={{
                backgroundColor: "var(--aurora-accent-soft)",
                color: "var(--aurora-accent)",
              }}
            >
              <Icon name="upload" size={22} />
            </div>
            <div className="text-[15px] font-semibold">{copy.dropFileTitle}</div>
            <div className="text-[12px]" style={{ color: "#A1A1AA" }}>
              {copy.dropFileHint}
            </div>
          </div>
        </div>
      )}

      {/* Non-intrusive Live Performance Diagnostics HUD — Apple Instrument Card */}
      {perfHudOpen && !backgroundMode && connectionState === "connected" && (
        <div
          data-testid="rd-perf-hud"
          className="absolute z-20 pointer-events-auto rounded-[20px] p-3 text-[11.5px] leading-snug w-[292px] max-w-[calc(100vw-24px)]"
          style={{
            top: `calc(${topBarOffset} + 52px)`,
            left: `calc(${topSafePaddingLeft} + 8px)`,
            ...STUDIO_PANEL_SURFACE,
            ...glassBackdrop("blur(20px) saturate(160%)"),
            fontVariantNumeric: "tabular-nums",
          }}
        >
          <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-white/10">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[12.5px] tracking-tight">
              <span
                aria-hidden="true"
                className="w-2 h-2 rounded-full"
                style={{ backgroundColor: qualityLimitationLabel ? "#FBBF24" : "#34C759" }}
              />
              <span>{copy.perfHudTitle}</span>
            </span>
            <button
              type="button"
              data-testid="rd-perf-hud-close"
              aria-label={copy.perfHudCloseAria}
              onClick={() => setPerfHudOpen(false)}
              className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
              style={{ color: "#A1A1AA" }}
            >
              <Icon name="close" size={12.5} />
            </button>
          </div>

          <div className="grid grid-cols-3 gap-1.5 mb-2.5">
            <div
              className="rounded-xl px-2 py-1.5 text-center"
              style={{ backgroundColor: "rgba(255, 255, 255, 0.05)", border: "1px solid rgba(255, 255, 255, 0.08)" }}
            >
              <div className="text-[13.5px] font-semibold" style={{ color: "#4ADE80" }}>
                {telemetry.fps !== null ? `${telemetry.fps}` : "--"}
              </div>
              <div className="text-[10px]" style={{ color: "#9898A3" }}>FPS</div>
            </div>
            <div
              className="rounded-xl px-2 py-1.5 text-center"
              style={{ backgroundColor: "rgba(255, 255, 255, 0.05)", border: "1px solid rgba(255, 255, 255, 0.08)" }}
            >
              <div className="text-[13.5px] font-semibold" style={{ color: "#F5F5F7" }}>
                {telemetry.rttMs !== null ? `${telemetry.rttMs}ms` : "--"}
              </div>
              <div className="text-[10px]" style={{ color: "#9898A3" }}>{connectionRouteLabel}</div>
            </div>
            <div
              className="rounded-xl px-2 py-1.5 text-center"
              style={{ backgroundColor: "rgba(255, 255, 255, 0.05)", border: "1px solid rgba(255, 255, 255, 0.08)" }}
            >
              <div className="text-[13.5px] font-semibold truncate" style={{ color: "#60A5FA" }}>
                {bitrateCompact ?? "--"}
              </div>
              <div className="text-[10px]" style={{ color: "#9898A3" }}>{copy.perfHudBitrate}</div>
            </div>
          </div>

          <div
            className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[11px] rounded-xl px-2.5 py-2"
            style={{ backgroundColor: "rgba(255, 255, 255, 0.035)", border: "1px solid rgba(255, 255, 255, 0.07)" }}
          >
            <span style={{ color: "#9898A3" }}>{copy.perfHudPipeline}</span>
            <span data-testid="rd-perf-hud-pipeline" className="text-right font-medium truncate">
              {engineBadgeText}
              {nativeEngineModeLabel ? ` · ${nativeEngineModeLabel}` : ""}
              {nativeVideoInfo?.encoder || telemetry.encoder
                ? ` (${nativeVideoInfo?.encoder ?? telemetry.encoder})`
                : ""}
            </span>

            <span style={{ color: "#9898A3" }}>{copy.perfHudResolutionFps}</span>
            <span className="text-right font-medium">
              {liveResolutionText ?? "--"} · {telemetry.fps !== null ? `${telemetry.fps}fps` : "--fps"}
            </span>

            <span style={{ color: "#9898A3" }}>{copy.perfHudBitrate}</span>
            <span className="text-right font-medium">
              {formatBitrateMbps(telemetry.bitrateKbps) ?? bitrateCompact ?? "--"}
            </span>

            <span style={{ color: "#9898A3" }}>{copy.perfHudRouteRtt}</span>
            <span className="text-right font-medium">
              {connectionRouteLabel} · {telemetry.rttMs !== null ? `${telemetry.rttMs}ms` : "--ms"}
            </span>

            <span style={{ color: "#9898A3" }}>{copy.perfHudEncodeLatency}</span>
            <span className="text-right font-medium">
              {telemetry.encodeMs !== null && telemetry.encodeMs !== undefined
                ? `${telemetry.encodeMs.toFixed(1)}ms`
                : "--"}
            </span>

            <span style={{ color: "#9898A3" }}>{copy.perfHudDecodeLatency}</span>
            <span data-testid="rd-perf-hud-decode-ms" className="text-right font-medium">
              {nativeDecodeMs !== null ? `${nativeDecodeMs.toFixed(1)}ms` : "--"}
            </span>

            <span style={{ color: "#9898A3" }}>{copy.perfHudStatus}</span>
            <span
              className="text-right font-semibold"
              style={{ color: qualityLimitationLabel ? "#FBBF24" : "#4ADE80" }}
            >
              {qualityLimitationLabel ?? copy.perfHudStatusHealthy}
            </span>
          </div>
        </div>
      )}

      {/* Main Video Stage (remains mounted identically across fullscreen & background PiP for 0ms resume) */}
      <div
        ref={stageRef}
        tabIndex={backgroundMode ? -1 : 0}
        data-testid="rd-video-stage"
        data-remote-cursor-shape={remoteCursorShape}
        onContextMenu={(e) => e.preventDefault()}
        onClick={backgroundMode ? () => onRestoreFromBackground?.() : undefined}
        onPointerDown={backgroundMode ? undefined : handleStagePointerDown}
        onPointerMove={backgroundMode ? undefined : handleStagePointerMove}
        onPointerUp={backgroundMode ? undefined : handleStagePointerUp}
        onDoubleClick={backgroundMode ? undefined : handleStageDoubleClick}
        onTouchStart={backgroundMode ? undefined : handleStageTouchStart}
        onTouchMove={backgroundMode ? undefined : handleStageTouchMove}
        onTouchEnd={backgroundMode ? undefined : handleStageTouchEnd}
        onTouchCancel={backgroundMode ? undefined : handleStageTouchCancel}
        className={
          backgroundMode && pipCollapsed
            ? "w-0 h-0 overflow-hidden opacity-0 pointer-events-none absolute"
            : `relative flex-1 w-full h-full flex items-center justify-center outline-none ${
                !backgroundMode && fitMode === "actual" ? "overflow-auto" : "overflow-hidden"
              }`
        }
        style={{
          touchAction: "none",
          overscrollBehavior: "none",
          WebkitTouchCallout: "none",
          WebkitUserSelect: "none",
          userSelect: "none",
          cursor: backgroundMode
            ? "pointer"
            : viewOnly || connectionState !== "connected"
              ? "default"
              : showLocalCursor && !(touchBarEnabled && touchInputMode === "trackpad")
                ? remoteCursorShape
                : "none",
        }}
      >
        <div
          ref={zoomLayerRef}
          className={
            fitMode === "actual"
              ? "relative flex items-center justify-center"
              : "relative w-full h-full flex items-center justify-center"
          }
          style={{
            transform:
              zoomScale > 1.01 || panOffset.x !== 0 || panOffset.y !== 0
                ? `translate3d(${panOffset.x}px, ${panOffset.y}px, 0) scale(${zoomScale})`
                : undefined,
            transformOrigin: "center center",
            willChange: zoomScale > 1.01 || panOffset.x !== 0 || panOffset.y !== 0 ? "transform" : undefined,
          }}
        >
          <canvas
            key={nativeCanvasKey}
            ref={nativeCanvasRef}
            data-testid="rd-native-canvas"
            className={
              fitMode === "contain"
                ? "w-full h-full object-contain block"
                : "max-w-none block"
            }
            style={{
              display:
                nativeVideoActive &&
                (connectionState === "connected" || connectionState === "reconnecting")
                  ? "block"
                  : "none",
              backgroundColor: "#000000",
              imageRendering: fitMode === "actual" ? "crisp-edges" : "auto",
            }}
          />

          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted={!audioEnabled}
            data-testid="rd-video"
            onLoadedMetadata={syncVideoMetrics}
            onResize={syncVideoMetrics}
            className={
              fitMode === "contain"
                ? "w-full h-full object-contain block"
                : "max-w-none block"
            }
            style={{
              display:
                !nativeVideoActive &&
                (connectionState === "connected" || connectionState === "reconnecting")
                  ? "block"
                  : "none",
              backgroundColor: "#000000",
              imageRendering: fitMode === "actual" ? "crisp-edges" : "auto",
            }}
          />

          {/* Zero-rerender DOM touch ripple feedback (toggled via refs without React state churn) */}
          <div
            ref={rippleOuterRef}
            aria-hidden="true"
            className="pointer-events-none absolute z-20"
            style={{
              display: "none",
              transform: "translate(-50%, -50%)",
            }}
          >
            <div
              ref={rippleRingRef}
              className="w-7 h-7 rounded-full flex items-center justify-center"
            >
              <span
                ref={rippleInnerRef}
                className="w-3 h-3 rounded-full"
                style={{ display: "none", border: "1.5px solid rgba(255, 255, 255, 0.95)" }}
              />
            </div>
          </div>

          {/* Active drag-lock indicator only during long-press trackpad drag (no permanent reticle knob over the real host cursor) */}
          {connectionState === "connected" && touchBarEnabled && touchInputMode === "trackpad" && isTrackpadDragging && !viewOnly && (
            <div
              ref={dragRingRef}
              aria-hidden="true"
              data-testid="rd-virtual-cursor"
              className="pointer-events-none absolute z-20"
              style={{
                left: `${cursorPositionPct.leftPct.toFixed(3)}%`,
                top: `${cursorPositionPct.topPct.toFixed(3)}%`,
                transform: "translate(-50%, -50%)",
              }}
            >
              <div
                className="w-5 h-5 rounded-full flex items-center justify-center"
                style={{
                  border: "2px solid var(--aurora-accent)",
                  backgroundColor: "var(--aurora-accent-soft)",
                  boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.55), 0 2px 10px rgba(0, 0, 0, 0.45)",
                }}
              />
            </div>
          )}
        </div>

        {/* Connecting / Reconnecting overlay */}
        {!backgroundMode && (connectionState === "connecting" || connectionState === "reconnecting") && (
          <div className="absolute inset-0 z-20 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(11, 13, 16, 0.72)" }}>
            <Glass
              padding={24}
              radius={20}
              className="w-full max-w-[360px] text-center"
              style={{
                backgroundColor: "rgba(24, 27, 33, 0.92)",
                border: "1px solid rgba(255, 255, 255, 0.14)",
                color: "#F5F5F7",
              }}
            >
              <div
                className="w-10 h-10 rounded-full mx-auto mb-3.5 border-2 animate-spin"
                style={{
                  borderColor: "rgba(255, 255, 255, 0.16)",
                  borderTopColor: "var(--aurora-accent)",
                }}
              />
              <div className="text-[15px] font-semibold mb-1">{displayName}</div>
              <div className="text-[12.5px]" style={{ color: "#A1A1AA" }}>
                {connectionState === "connecting" ? copy.connecting : copy.reconnecting}
              </div>
            </Glass>
          </div>
        )}

        {/* Pre-connect / Permission Guidance / Offline / Error Card */}
        {!backgroundMode && showGuidanceScreen && (
          <div
            className="absolute inset-0 z-20 flex items-center justify-center p-4 overflow-y-auto"
            style={{
              paddingTop: "calc(16px + env(safe-area-inset-top, 0px))",
              paddingBottom: "calc(16px + env(safe-area-inset-bottom, 0px))",
              backgroundColor: "var(--aurora-bg-grouped)",
              color: "var(--aurora-fg1)",
            }}
          >
            <Glass padding={24} radius={22} className="w-full max-w-[480px]">
              {/* Card Header */}
              <div className="flex items-center justify-between gap-3 mb-5">
                <div className="flex items-center gap-3 min-w-0">
                  <PlatformGlyph name={displayName} size={42} />
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium" style={{ color: "var(--aurora-fg4)" }}>
                      {copy.remoteDesktop}
                    </div>
                    <h1 className="text-[16px] font-semibold truncate m-0" style={{ color: "var(--aurora-fg1)" }}>
                      {displayName}
                    </h1>
                  </div>
                </div>
                <Link
                  href={safeBackHref}
                  data-testid="rd-back-link"
                  onClick={handleBackClick}
                  className="aurora-btn aurora-btn-sm aurora-btn-ghost shrink-0"
                  style={{ textDecoration: "none" }}
                >
                  <Icon name="arrow_left" size={13} />
                  <span>{backLabel}</span>
                </Link>
              </div>

              {statusLoading ? (
                <div data-testid="rd-status-loading" className="py-6 text-center">
                  <div
                    className="w-8 h-8 rounded-full mx-auto mb-3 border-2 animate-spin"
                    style={{
                      borderColor: "var(--aurora-border-strong)",
                      borderTopColor: "var(--aurora-accent)",
                    }}
                  />
                  <div className="text-[14px] font-medium mb-1" style={{ color: "var(--aurora-fg1)" }}>
                    {copy.checkingDevice}
                  </div>
                  <div className="text-[12.5px]" style={{ color: "var(--aurora-fg3)" }}>
                    {copy.checkingSubtitle}
                  </div>
                </div>
              ) : statusError ? (
                <GuidanceBlock
                  tone="danger"
                  icon="alert_circle"
                  title={copy.statusLoadError}
                  description={statusError}
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.retryCheck}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-glass"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : deviceStatus && !deviceStatus.online ? (
                <GuidanceBlock
                  tone="warn"
                  icon="alert"
                  title={copy.offlineTitle}
                  description={deviceStatus.reason || copy.offlineDesc}
                  testId="rd-guide-offline"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.retryCheck}
                    </Btn>
                    <Link
                      href={safeBackHref}
                      onClick={handleBackClick}
                      className="aurora-btn aurora-btn-sm aurora-btn-glass"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="arrow_left" size={13} />
                      <span>{backLabel}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : deviceStatus && !deviceStatus.supported ? (
                <GuidanceBlock
                  tone="warn"
                  icon="info"
                  title={copy.unsupportedTitle}
                  description={deviceStatus.reason || copy.unsupportedDesc}
                  testId="rd-guide-unsupported"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                    <Link
                      href={safeBackHref}
                      onClick={handleBackClick}
                      className="aurora-btn aurora-btn-sm aurora-btn-glass"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="arrow_left" size={13} />
                      <span>{backLabel}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : missingScreenRecording ? (
                <GuidanceBlock
                  tone="warn"
                  icon="lock"
                  title={copy.macScreenTitle}
                  description={copy.macScreenDesc}
                  steps={copy.macScreenSteps}
                  testId="rd-guide-mac-screen"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.recheckPermissions}
                    </Btn>
                    <Btn
                      size="sm"
                      variant="glass"
                      icon="video"
                      onClick={() => {
                        void startConnection(false);
                      }}
                    >
                      {copy.tryConnectAnyway}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-ghost"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : missingAccessibility ? (
                <GuidanceBlock
                  tone="warn"
                  icon="lock"
                  title={copy.macAccessTitle}
                  description={copy.macAccessDesc}
                  steps={copy.macAccessSteps}
                  testId="rd-guide-mac-accessibility"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="eye"
                      onClick={() => {
                        void startConnection(true);
                      }}
                    >
                      {copy.continueViewOnly}
                    </Btn>
                    <Btn
                      size="sm"
                      variant="glass"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.recheckPermissions}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-ghost"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : (
                <GuidanceBlock
                  tone={connectionState === "failed" ? "danger" : "accent"}
                  icon={connectionState === "failed" ? "alert_circle" : "devices"}
                  title={
                    connectionState === "failed"
                      ? copy.connectionFailed
                      : connectionState === "disconnected"
                        ? copy.disconnected
                        : copy.remoteDesktop
                  }
                  description={
                    connectionDetail ||
                    (effectivePermissions?.uacNotice ?? copy.checkingSubtitle)
                  }
                  testId="rd-guide-ready"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="play"
                      onClick={() => {
                        void startConnection(false);
                      }}
                    >
                      {connectionState === "idle" ? copy.startConnect : copy.reconnect}
                    </Btn>
                    <Btn
                      size="sm"
                      variant="glass"
                      icon="eye"
                      onClick={() => {
                        void startConnection(true);
                      }}
                    >
                      {copy.continueViewOnly}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-ghost"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              )}
            </Glass>
          </div>
        )}
      </div>

      {/* Collapsible Bottom Touch Shortcut Bar (Mobile / Tablet / Desktop Preview) */}
      {!backgroundMode && connectionState === "connected" && touchBarEnabled && (
        <div
          data-testid="rd-touch-bar"
          className="absolute left-0 right-0 z-30 flex flex-col items-center pointer-events-none"
          style={{
            bottom: virtualLandscape ? 0 : `${keyboardInsetPx}px`,
            paddingLeft: topSafePaddingLeft,
            paddingRight:
              virtualLandscape && keyboardInsetPx > 0
                ? `calc(${keyboardInsetPx}px + 8px)`
                : topSafePaddingRight,
            paddingBottom:
              keyboardInsetPx > 0 || virtualLandscape
                ? "6px"
                : "max(8px, env(safe-area-inset-bottom, 0px))",
          }}
        >
          {/* Collapse / Expand handle */}
          <button
            type="button"
            aria-label={touchBarCollapsed ? copy.expandTouchBar : copy.collapseTouchBar}
            onClick={() => setTouchBarCollapsed((v) => !v)}
            className="pointer-events-auto mb-1 inline-flex items-center gap-1 rounded-full px-3 py-0.5 text-[11px] font-medium cursor-pointer"
            style={{
              backgroundColor: "rgba(22, 24, 29, 0.84)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              color: "#D4D4D8",
            }}
          >
            <Icon name={touchBarCollapsed ? "chevron_up" : "chevron_down"} size={12} />
            {touchBarCollapsed && <span>{copy.touchKeyboard}</span>}
          </button>

          {!touchBarCollapsed && (
            <div
              className="pointer-events-auto w-full max-w-[820px] rounded-2xl p-2 flex flex-col gap-1.5"
              style={{
                backgroundColor: disableVideoBackdropBlur ? "rgba(18, 20, 25, 0.95)" : "rgba(20, 22, 27, 0.92)",
                ...glassBackdrop("blur(22px) saturate(160%)"),
                border: "1px solid rgba(255, 255, 255, 0.14)",
                boxShadow: "0 -6px 28px rgba(0, 0, 0, 0.45)",
              }}
            >
              {/* Direct Real-Time Mobile Keyboard Bridge (always mounted for synchronous 1-tap iOS/Android focus; zero Send button needed) */}
              <div
                data-testid="rd-ime-strip"
                onClick={() => {
                  if (imeOpen) openDirectKeyboard();
                }}
                className={
                  imeOpen
                    ? "flex items-center gap-2 pb-1.5 border-b"
                    : "sr-only"
                }
                style={imeOpen ? { borderColor: "rgba(255,255,255,0.10)" } : undefined}
              >
                {imeOpen && (
                  <span
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                    style={{
                      backgroundColor: "rgba(48, 209, 88, 0.14)",
                      color: "#30D158",
                      border: "1px solid rgba(48, 209, 88, 0.28)",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className="w-1.5 h-1.5 rounded-full"
                      style={{ backgroundColor: "#30D158" }}
                    />
                    <span>{copy.imeLiveBadge}</span>
                  </span>
                )}
                <div className="relative flex-1 min-w-0 flex items-center">
                  <input
                    ref={imeInputRef}
                    type="text"
                    defaultValue={IME_SENTINEL}
                    data-testid="rd-ime-input"
                    aria-label={copy.touchKeyboard}
                    aria-hidden={!imeOpen}
                    tabIndex={imeOpen ? 0 : -1}
                    onChange={handleImeChange}
                    onCompositionStart={handleImeCompositionStart}
                    onCompositionEnd={handleImeCompositionEnd}
                    onKeyDown={handleImeKeyDown}
                    enterKeyHint="enter"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    className="w-full min-w-0 bg-transparent rounded-lg px-2 py-1 text-[16px] sm:text-[13.5px] outline-none"
                    style={{
                      color: imeComposing ? "#F5F5F7" : "transparent",
                      caretColor: imeComposing ? "var(--aurora-accent)" : "transparent",
                    }}
                  />
                  {imeOpen && !imeComposing && (
                    <span
                      data-testid="rd-ime-live-status"
                      className="pointer-events-none absolute inset-0 flex items-center px-2 text-[12px] truncate"
                      style={{ color: imeLiveEcho ? "#E5E5EA" : "#A1A1AA" }}
                    >
                      {imeLiveEcho
                        ? `${copy.imeSentEchoPrefix}: ${imeLiveEcho}`
                        : copy.imeLiveHint}
                    </span>
                  )}
                </div>
                {imeOpen && (
                  <button
                    type="button"
                    data-testid="rd-ime-close-btn"
                    aria-label={copy.imeCloseAria}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeDirectKeyboard();
                    }}
                    className="inline-flex items-center justify-center w-7 h-7 rounded-lg shrink-0 cursor-pointer"
                    style={{ backgroundColor: "rgba(255,255,255,0.08)", color: "#E5E5EA" }}
                  >
                    <Icon name="close" size={13} />
                  </button>
                )}
              </div>

              {/* Quick combo letter keys shown whenever Ctrl / Cmd / Alt / Shift is latched */}
              {hasAnyLatch && (
                <div
                  data-testid="rd-combo-strip"
                  className="flex items-center gap-1.5 overflow-x-auto pb-1 border-b"
                  style={{ borderColor: "rgba(255,255,255,0.10)" }}
                >
                  <span className="text-[10.5px] shrink-0 px-1" style={{ color: "var(--aurora-accent)" }}>
                    {copy.comboHint}
                  </span>
                  {QUICK_COMBO_LETTERS.map((letter) => (
                    <TouchKeyButton
                      key={letter}
                      label={letter}
                      testId={`rd-combo-key-${letter}`}
                      onClick={() => sendTouchKey(letter)}
                    />
                  ))}
                </div>
              )}

              {/* Main Touch Shortcut Keys Row (ordered by real daily frequency on mobile) */}
              <div
                className="flex items-center gap-1.5 overflow-x-auto py-0.5"
                style={{ touchAction: "pan-x" }}
              >
                <TouchKeyButton
                  icon="edit"
                  label={copy.touchKeyboard}
                  active={imeOpen}
                  testId="rd-touch-keyboard-btn"
                  onClick={() => {
                    if (imeOpenRef.current) {
                      closeDirectKeyboard();
                    } else {
                      openDirectKeyboard();
                    }
                  }}
                />
                <TouchKeyButton
                  label={copy.touchScrollLock}
                  active={touchScrollLock && touchInputMode === "direct"}
                  disabled={viewOnly}
                  ariaLabel={copy.touchScrollLockAria}
                  testId="rd-touch-scroll-lock-btn"
                  onClick={() => {
                    if (touchInputMode === "trackpad") {
                      setTouchInputMode("direct");
                      writeStoredTouchInputMode("direct");
                      setTouchScrollLock(true);
                      writeStoredTouchScrollLock(true);
                      return;
                    }
                    setTouchScrollLock((v) => {
                      const next = !v;
                      writeStoredTouchScrollLock(next);
                      return next;
                    });
                  }}
                />
                <TouchKeyButton
                  label={touchInputMode === "trackpad" ? copy.touchTrackpad : copy.touchDirect}
                  active={touchInputMode === "direct"}
                  testId="rd-touch-mode-btn"
                  onClick={() => {
                    setTouchInputMode((m) => {
                      const next: TouchInputMode = m === "trackpad" ? "direct" : "trackpad";
                      writeStoredTouchInputMode(next);
                      return next;
                    });
                  }}
                />
                <TouchKeyButton
                  icon={zoomScale > 1.05 ? "zoom_out" : "zoom_in"}
                  label={zoomScale > 1.05 ? `${zoomScale.toFixed(1).replace(/\.0$/, "")}x` : "1x"}
                  active={zoomScale > 1.05}
                  ariaLabel={copy.zoomQuickToggle}
                  testId="rd-touch-zoom-btn"
                  onClick={handleQuickZoomToggle}
                />
                {displays.length > 1 && (
                  <TouchKeyButton
                    icon="devices"
                    label={`${copy.switchDisplayShort} ${Math.max(1, displays.findIndex((d) => d.id === activeDisplayId) + 1)}/${displays.length}`}
                    testId="rd-touch-switch-display-btn"
                    onClick={handleCycleDisplay}
                  />
                )}
                <TouchKeyButton
                  label={copy.keyPaste}
                  disabled={viewOnly}
                  testId="rd-touch-paste-btn"
                  onClick={() => {
                    const activeClient = clientRef.current;
                    if (!activeClient) return;
                    void syncLocalClipboardWithTimeout(140)
                      .catch(() => undefined)
                      .finally(() => {
                        if (clientRef.current !== activeClient) return;
                        activeClient.sendShortcut([hostIsMac ? "Meta" : "Control", "v"]);
                      });
                  }}
                />
                <TouchKeyButton
                  label={copy.keyCopy}
                  disabled={viewOnly}
                  testId="rd-touch-copy-btn"
                  onClick={() => clientRef.current?.sendShortcut([hostIsMac ? "Meta" : "Control", "c"])}
                />
                <TouchKeyButton
                  label={copy.keyEnter}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Enter", "Enter")}
                />
                <TouchKeyButton
                  label={copy.keyBackspace}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Backspace", "Backspace")}
                />
                <TouchKeyButton
                  label={copy.switchAppShort}
                  disabled={viewOnly}
                  testId="rd-touch-switch-app-btn"
                  onClick={() => clientRef.current?.sendShortcut([hostIsMac ? "Meta" : "Alt", "Tab"])}
                />
                <TouchKeyButton
                  label="Esc"
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Escape", "Escape")}
                />
                <TouchKeyButton
                  label="Tab"
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Tab", "Tab")}
                />
                <TouchKeyButton
                  label="Shift"
                  active={latchedModifiers.shift}
                  disabled={viewOnly}
                  testId="rd-mod-shift"
                  onClick={() => toggleModifierLatch("shift")}
                />
                <TouchKeyButton
                  label="Ctrl"
                  active={latchedModifiers.ctrl}
                  disabled={viewOnly}
                  testId="rd-mod-ctrl"
                  onClick={() => toggleModifierLatch("ctrl")}
                />
                <TouchKeyButton
                  label={hostIsMac ? "Cmd" : "Win"}
                  active={latchedModifiers.meta}
                  disabled={viewOnly}
                  testId="rd-mod-meta"
                  onClick={() => toggleModifierLatch("meta")}
                />
                <TouchKeyButton
                  label="Alt"
                  active={latchedModifiers.alt}
                  disabled={viewOnly}
                  testId="rd-mod-alt"
                  onClick={() => toggleModifierLatch("alt")}
                />
                <TouchKeyButton
                  icon="arrow_up"
                  ariaLabel={copy.arrowUp}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowUp", "ArrowUp")}
                />
                <TouchKeyButton
                  icon="arrow_down"
                  ariaLabel={copy.arrowDown}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowDown", "ArrowDown")}
                />
                <TouchKeyButton
                  icon="arrow_left"
                  ariaLabel={copy.arrowLeft}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowLeft", "ArrowLeft")}
                />
                <TouchKeyButton
                  icon="arrow_right"
                  ariaLabel={copy.arrowRight}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowRight", "ArrowRight")}
                />
                <TouchKeyButton
                  icon="chevron_up"
                  label={copy.scrollUp}
                  disabled={viewOnly}
                  testId="rd-touch-scroll-up"
                  onClick={() => sendTouchScroll(-240)}
                />
                <TouchKeyButton
                  icon="chevron_down"
                  label={copy.scrollDown}
                  disabled={viewOnly}
                  testId="rd-touch-scroll-down"
                  onClick={() => sendTouchScroll(240)}
                />
                <TouchKeyButton
                  label={copy.leftClick}
                  disabled={viewOnly}
                  onClick={() => sendVirtualMouseClick("left")}
                />
                <TouchKeyButton
                  label={copy.rightClick}
                  disabled={viewOnly}
                  onClick={() => sendVirtualMouseClick("right")}
                />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolbarDivider() {
  return (
    <span
      aria-hidden="true"
      className="h-4 w-px mx-0.5 shrink-0"
      style={{ backgroundColor: "rgba(255, 255, 255, 0.12)" }}
    />
  );
}

function PopoverHeader({
  icon,
  title,
  closeAria,
  onClose,
}: {
  icon: IconName;
  title: string;
  closeAria: string;
  onClose: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-0.5 pb-1 border-b" style={{ borderColor: "rgba(255, 255, 255, 0.08)" }}>
      <div className="flex items-center gap-2 min-w-0">
        <span
          className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
          style={{ backgroundColor: "rgba(10, 132, 255, 0.18)", color: "#60A5FA" }}
        >
          <Icon name={icon} size={13.5} />
        </span>
        <span className="text-[13px] font-semibold tracking-tight truncate" style={{ color: "#F5F5F7" }}>
          {title}
        </span>
      </div>
      <button
        type="button"
        aria-label={closeAria}
        onClick={onClose}
        className="inline-flex items-center justify-center w-6 h-6 rounded-lg hover:bg-white/10 transition-colors cursor-pointer shrink-0"
        style={{ color: "#9898A3" }}
      >
        <Icon name="close" size={13} />
      </button>
    </div>
  );
}

function PopoverSectionCard({
  title,
  children,
}: {
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      {title && (
        <div className="text-[11.5px] font-semibold px-1.5" style={{ color: "#A1A1AE" }}>
          {title}
        </div>
      )}
      <div
        className="rounded-2xl p-1 flex flex-col gap-0.5"
        style={{
          backgroundColor: "rgba(255, 255, 255, 0.04)",
          border: "1px solid rgba(255, 255, 255, 0.08)",
        }}
      >
        {children}
      </div>
    </div>
  );
}

function LiveStreamMetricsBanner({
  summary,
  fps,
  rttMs,
  engineBadge,
  pipelineModeLabel,
  decodeMs,
  isNative,
  limitationLabel,
}: {
  summary: string;
  fps: number | null;
  rttMs?: number | null;
  engineBadge?: string;
  pipelineModeLabel?: string | null;
  decodeMs?: number | null;
  isNative?: boolean;
  limitationLabel?: string | null;
}) {
  return (
    <div
      data-testid="rd-live-stream-metrics"
      className="flex flex-col gap-2 px-3 py-2.5 rounded-2xl text-[11.5px] font-medium min-w-0"
      style={{
        backgroundColor: "rgba(255, 255, 255, 0.055)",
        border: "1px solid rgba(255, 255, 255, 0.10)",
        boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.08)",
        color: "#E5E5EA",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="inline-flex items-center gap-1.5 min-w-0 flex-1">
          <span
            aria-hidden="true"
            className="inline-block w-2 h-2 rounded-full shrink-0"
            style={{
              backgroundColor: limitationLabel ? "#FBBF24" : "#34C759",
              boxShadow: limitationLabel ? "0 0 8px rgba(251, 191, 36, 0.45)" : "0 0 8px rgba(52, 199, 89, 0.45)",
            }}
          />
          <span className="truncate font-semibold text-[12px]" style={{ color: "#F5F5F7" }}>
            {summary}
          </span>
        </span>
        <span className="inline-flex items-center gap-1.5 shrink-0 text-[11px]" style={{ color: "#C7C7D1" }}>
          {fps !== null && <span className="font-semibold" style={{ color: "#4ADE80" }}>{fps}fps</span>}
          {rttMs !== null && rttMs !== undefined && (
            <>
              <span className="opacity-35">·</span>
              <span>{rttMs}ms</span>
            </>
          )}
        </span>
      </div>
      {(engineBadge || pipelineModeLabel || (decodeMs !== null && decodeMs !== undefined) || limitationLabel) && (
        <div className="flex items-center gap-1.5 flex-wrap text-[10.5px]">
          {engineBadge && (
            <span
              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 font-semibold"
              style={
                isNative
                  ? {
                      backgroundColor: "rgba(52, 199, 89, 0.16)",
                      color: "#4ADE80",
                      border: "1px solid rgba(52, 199, 89, 0.28)",
                    }
                  : {
                      backgroundColor: "rgba(255, 255, 255, 0.08)",
                      color: "#D4D4D8",
                      border: "1px solid rgba(255, 255, 255, 0.12)",
                    }
              }
            >
              {isNative && <Icon name="zap" size={10} />}
              <span>{engineBadge}</span>
            </span>
          )}
          {pipelineModeLabel && (
            <span
              data-testid="rd-pipeline-mode-badge"
              className="inline-flex items-center rounded-lg px-2 py-0.5 font-semibold"
              style={{
                backgroundColor: "rgba(10, 132, 255, 0.16)",
                color: "#60A5FA",
                border: "1px solid rgba(10, 132, 255, 0.28)",
              }}
            >
              {pipelineModeLabel}
            </span>
          )}
          {decodeMs !== null && decodeMs !== undefined && (
            <span
              data-testid="rd-decode-latency-badge"
              className="inline-flex items-center rounded-lg px-2 py-0.5 font-medium"
              style={{
                backgroundColor: "rgba(255, 255, 255, 0.07)",
                color: "#D4D4D8",
                border: "1px solid rgba(255, 255, 255, 0.10)",
              }}
            >
              {decodeMs.toFixed(1)}ms
            </span>
          )}
          {limitationLabel && (
            <span
              className="inline-flex items-center rounded-lg px-2 py-0.5 font-semibold"
              style={{
                backgroundColor: "rgba(255, 159, 10, 0.16)",
                color: "#FBBF24",
                border: "1px solid rgba(255, 159, 10, 0.28)",
              }}
            >
              {limitationLabel}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function CodecModeToggleSection({
  title,
  sharpLabel,
  compatLabel,
  value,
  onChange,
}: {
  title: string;
  sharpLabel: string;
  compatLabel: string;
  value: RemoteDesktopCodecPreference;
  onChange: (pref: RemoteDesktopCodecPreference) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-[11.5px] font-semibold px-1.5" style={{ color: "#A1A1AE" }}>
        {title}
      </div>
      <div
        role="group"
        aria-label={title}
        className="grid grid-cols-2 gap-1 p-1 rounded-2xl"
        style={{
          backgroundColor: "rgba(0, 0, 0, 0.28)",
          border: "1px solid rgba(255, 255, 255, 0.08)",
          boxShadow: "inset 0 1px 2px rgba(0, 0, 0, 0.35)",
        }}
      >
        <button
          type="button"
          data-testid="rd-codec-compat"
          aria-pressed={value === "compat"}
          onClick={() => onChange("compat")}
          className="px-2 py-1.5 rounded-xl text-[11.5px] font-medium text-center transition-colors cursor-pointer min-w-0 truncate"
          style={
            value === "compat"
              ? {
                  backgroundColor: "#0A84FF",
                  color: "#FFFFFF",
                  boxShadow: "0 2px 8px rgba(10, 132, 255, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.24)",
                }
              : {
                  backgroundColor: "transparent",
                  color: "#B4B4BF",
                }
          }
        >
          {compatLabel}
        </button>
        <button
          type="button"
          data-testid="rd-codec-sharp"
          aria-pressed={value === "sharp"}
          onClick={() => onChange("sharp")}
          className="px-2 py-1.5 rounded-xl text-[11.5px] font-medium text-center transition-colors cursor-pointer min-w-0 truncate"
          style={
            value === "sharp"
              ? {
                  backgroundColor: "#0A84FF",
                  color: "#FFFFFF",
                  boxShadow: "0 2px 8px rgba(10, 132, 255, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.24)",
                }
              : {
                  backgroundColor: "transparent",
                  color: "#B4B4BF",
                }
          }
        >
          {sharpLabel}
        </button>
      </div>
    </div>
  );
}

function ToolbarButton({
  icon,
  label,
  labelBreakpoint = "md",
  active,
  ariaLabel,
  testId,
  onClick,
}: {
  icon: IconName;
  label?: string;
  labelBreakpoint?: "md" | "lg" | "xl" | "2xl";
  active?: boolean;
  ariaLabel: string;
  testId?: string;
  onClick: () => void;
}) {
  const labelVisibilityClass =
    labelBreakpoint === "2xl"
      ? "hidden 2xl:inline whitespace-nowrap"
      : labelBreakpoint === "xl"
        ? "hidden xl:inline whitespace-nowrap"
        : labelBreakpoint === "lg"
          ? "hidden lg:inline whitespace-nowrap"
          : "hidden md:inline whitespace-nowrap";

  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={ariaLabel}
      aria-pressed={active}
      onClick={onClick}
      className="inline-flex items-center justify-center gap-1.5 h-8 min-w-8 px-2 rounded-xl text-[12px] font-medium shrink-0 transition-colors hover:bg-white/[0.12] cursor-pointer"
      style={{
        backgroundColor: active ? "rgba(10, 132, 255, 0.22)" : "rgba(255, 255, 255, 0.055)",
        color: active ? "#60A5FA" : "#E5E5EA",
        border: active ? "1px solid rgba(10, 132, 255, 0.44)" : "1px solid rgba(255, 255, 255, 0.08)",
      }}
    >
      <Icon name={icon} size={13.5} />
      {label && <span className={labelVisibilityClass}>{label}</span>}
    </button>
  );
}

function PopoverToggleRow({
  icon,
  label,
  checked,
  disabled,
  testId,
  onClick,
}: {
  icon: IconName;
  label: string;
  checked: boolean;
  disabled?: boolean;
  testId?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className="w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-xl text-left text-[12.5px] transition-colors hover:bg-white/[0.07] disabled:opacity-40 cursor-pointer"
      style={{ color: "#F5F5F7" }}
    >
      <span className="flex items-center gap-2.5 min-w-0">
        <span
          className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
          style={{
            backgroundColor: checked ? "rgba(52, 199, 89, 0.16)" : "rgba(255, 255, 255, 0.07)",
            color: checked ? "#4ADE80" : "#C7C7D1",
          }}
        >
          <Icon name={icon} size={13} />
        </span>
        <span className="truncate font-medium">{label}</span>
      </span>
      <span
        aria-hidden="true"
        className="w-9 h-5 rounded-full relative transition-colors shrink-0 flex items-center px-0.5"
        style={{
          backgroundColor: checked ? "#34C759" : "rgba(255, 255, 255, 0.18)",
          boxShadow: "inset 0 1px 2px rgba(0, 0, 0, 0.28)",
        }}
      >
        <span
          className="w-4 h-4 rounded-full transition-transform"
          style={{
            backgroundColor: "#FFFFFF",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.35)",
            transform: checked ? "translateX(16px)" : "translateX(0px)",
          }}
        />
      </span>
    </button>
  );
}

function CompactActionTile({
  icon,
  label,
  active,
  disabled,
  testId,
  onClick,
}: {
  icon: IconName;
  label: string;
  active?: boolean;
  disabled?: boolean;
  testId?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className="flex items-center gap-2 px-2.5 py-2 rounded-xl text-[11.5px] font-medium text-left transition-colors hover:bg-white/[0.11] disabled:opacity-40 cursor-pointer min-w-0"
      style={{
        backgroundColor: active ? "rgba(10, 132, 255, 0.20)" : "rgba(255, 255, 255, 0.055)",
        color: active ? "#93C5FD" : "#F5F5F7",
        border: active ? "1px solid rgba(10, 132, 255, 0.42)" : "1px solid rgba(255, 255, 255, 0.08)",
      }}
    >
      <Icon name={icon} size={13.5} className="shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}

function TouchKeyButton({
  icon,
  label,
  active,
  disabled,
  ariaLabel,
  testId,
  onClick,
}: {
  icon?: IconName;
  label?: string;
  active?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={ariaLabel || label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex items-center justify-center gap-1 min-h-[34px] min-w-[36px] px-2.5 rounded-xl text-[12px] font-medium shrink-0 transition-colors active:scale-95 disabled:opacity-40 cursor-pointer"
      style={{
        backgroundColor: active ? "var(--aurora-accent-soft)" : "rgba(255, 255, 255, 0.08)",
        color: active ? "var(--aurora-accent)" : "#F5F5F7",
        border: active ? "1px solid var(--aurora-accent-border)" : "1px solid rgba(255, 255, 255, 0.12)",
      }}
    >
      {icon && <Icon name={icon} size={13.5} />}
      {label && <span className="whitespace-nowrap">{label}</span>}
    </button>
  );
}

function SharpnessToggleSection({
  title,
  offLabel,
  standardLabel,
  crispLabel,
  value,
  onChange,
}: {
  title: string;
  offLabel: string;
  standardLabel: string;
  crispLabel: string;
  value: SharpnessPreset;
  onChange: (next: SharpnessPreset) => void;
}) {
  const options: Array<{ id: SharpnessPreset; label: string }> = [
    { id: "off", label: offLabel },
    { id: "standard", label: standardLabel },
    { id: "crisp", label: crispLabel },
  ];
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-[11.5px] font-semibold px-1.5" style={{ color: "#A1A1AE" }}>
        {title}
      </div>
      <div
        className="grid grid-cols-3 gap-1 p-1 rounded-2xl"
        style={{
          backgroundColor: "rgba(0, 0, 0, 0.28)",
          border: "1px solid rgba(255, 255, 255, 0.08)",
          boxShadow: "inset 0 1px 2px rgba(0, 0, 0, 0.35)",
        }}
      >
        {options.map((opt) => {
          const active = value === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              data-testid={`rd-sharpness-${opt.id}`}
              aria-pressed={active}
              onClick={() => onChange(opt.id)}
              className="px-2 py-1.5 rounded-xl text-[11.5px] font-medium text-center cursor-pointer transition-colors"
              style={
                active
                  ? {
                      backgroundColor: "#0A84FF",
                      color: "#FFFFFF",
                      boxShadow: "0 2px 8px rgba(10, 132, 255, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.24)",
                    }
                  : {
                      backgroundColor: "transparent",
                      color: "#B4B4BF",
                    }
              }
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function GuidanceBlock({
  tone,
  icon,
  title,
  description,
  steps,
  testId,
  children,
}: {
  tone: "accent" | "warn" | "danger";
  icon: IconName;
  title: string;
  description: string;
  steps?: string[];
  testId?: string;
  children: React.ReactNode;
}) {
  const toneColors =
    tone === "danger"
      ? { bg: "var(--aurora-danger-soft)", fg: "var(--aurora-danger)" }
      : tone === "warn"
        ? { bg: "var(--aurora-warn-soft)", fg: "var(--aurora-warn)" }
        : { bg: "var(--aurora-accent-soft)", fg: "var(--aurora-accent)" };

  return (
    <div data-testid={testId}>
      <div className="flex items-start gap-3">
        <div
          className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
          style={{ backgroundColor: toneColors.bg, color: toneColors.fg }}
        >
          <Icon name={icon} size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold m-0 mb-1" style={{ color: "var(--aurora-fg1)" }}>
            {title}
          </h2>
          <p className="text-[13px] leading-relaxed m-0" style={{ color: "var(--aurora-fg3)" }}>
            {description}
          </p>
        </div>
      </div>

      {steps && steps.length > 0 && (
        <ol
          className="mt-4 mb-0 pl-5 flex flex-col gap-1.5 text-[12.5px] leading-relaxed"
          style={{
            color: "var(--aurora-fg2)",
            backgroundColor: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            borderRadius: 14,
            padding: "12px 14px 12px 30px",
          }}
        >
          {steps.map((step, idx) => (
            <li key={idx}>{step}</li>
          ))}
        </ol>
      )}

      {children}
    </div>
  );
}

export default RemoteDesktopViewer;
