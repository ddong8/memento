import { BrowserWindow, clipboard, ClipboardItem, nativeImage, net, ShareMenu } from "electron";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deviceFilePath, managedPolicy, pathAllowed } from "@memento/daemon";
import { activateWeChatApp, formatShareTextForWeChat, stageShareFile, writeFileToOsClipboard } from "./file-share";
import { isSensitiveLocalPath } from "./helpers";

export function normalizeLocalReadPath(filePath: unknown): string | null {
  if (typeof filePath !== "string") return null;
  let clean = filePath.trim();
  if (clean.startsWith("file://")) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      clean = clean.replace(/^file:\/\//, "");
    }
  } else {
    try {
      clean = decodeURI(clean);
    } catch {}
  }
  clean = deviceFilePath(clean);
  return clean || null;
}

export async function readLocalPreviewFile(resolvedReal: string): Promise<{ content?: string; error?: string }> {
  const st = await stat(resolvedReal);
  if (st.isDirectory()) {
    return { error: "Path is a directory" };
  }
  if (st.size > 10 * 1024 * 1024) {
    return { error: "文件过大，工作台暂不支持直接预览超过 10MB 的文本文件" };
  }
  const content = await readFile(resolvedReal, "utf-8");
  return { content };
}

/** Real-file sharing for WeChat Desktop (copy OS file to clipboard + optional activate WeChat). */
export async function copyFileForWeChat(
  rawOpts: unknown,
  ctx: { authToken?: string; trustedOrigins: string[] },
): Promise<{ ok: boolean; filePath?: string; wechatOpened?: boolean; error?: string }> {
  const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
    localPath?: unknown;
    url?: unknown;
    filename?: unknown;
    openWeChat?: unknown;
  };
  const localPath = typeof opts.localPath === "string" && opts.localPath.trim()
    ? deviceFilePath(opts.localPath.trim())
    : undefined;
  const url = typeof opts.url === "string" ? opts.url.trim() : undefined;
  const filename = typeof opts.filename === "string" ? opts.filename.trim() : undefined;
  const openWeChat = opts.openWeChat !== false;

  const staged = await stageShareFile({
    localPath,
    url,
    filename,
    authToken: ctx.authToken,
    trustedOrigins: ctx.trustedOrigins,
    fetchFn: (u, init) => net.fetch(u, init),
  });
  if (!staged.ok || !staged.filePath) {
    return { ok: false, error: staged.error || "文件准备失败" };
  }
  const copied = await writeFileToOsClipboard(staged.filePath, process.platform, {
    clipboard: {
      writeUriList: async (uriList: string) => {
        await clipboard.write([new ClipboardItem({ "text/uri-list": uriList })]);
      },
    },
  });
  if (!copied.ok) {
    return { ok: false, error: copied.error || "写入系统剪贴板失败" };
  }
  const wechatOpened = openWeChat ? await activateWeChatApp(process.platform) : false;
  return { ok: true, filePath: staged.filePath, wechatOpened };
}

/** macOS native ShareMenu for local/staged files (macOS-only in Electron). */
export async function openSystemShareFileMenu(
  rawOpts: unknown,
  ctx: { authToken?: string; trustedOrigins: string[]; win: BrowserWindow | undefined },
): Promise<{ ok: boolean; filePath?: string; unsupported?: boolean; error?: string }> {
  if (process.platform !== "darwin") {
    return { ok: false, unsupported: true, error: "当前系统暂不支持原生系统分享菜单，请使用「发给微信」" };
  }
  const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
    localPath?: unknown;
    url?: unknown;
    filename?: unknown;
  };
  const localPath = typeof opts.localPath === "string" && opts.localPath.trim()
    ? deviceFilePath(opts.localPath.trim())
    : undefined;
  const url = typeof opts.url === "string" ? opts.url.trim() : undefined;
  const filename = typeof opts.filename === "string" ? opts.filename.trim() : undefined;
  const staged = await stageShareFile({
    localPath,
    url,
    filename,
    authToken: ctx.authToken,
    trustedOrigins: ctx.trustedOrigins,
    fetchFn: (u, init) => net.fetch(u, init),
  });
  if (!staged.ok || !staged.filePath) {
    return { ok: false, error: staged.error || "文件准备失败" };
  }
  if (ctx.win && !ctx.win.isDestroyed()) {
    const shareMenu = new ShareMenu({ filePaths: [staged.filePath] });
    shareMenu.popup({ window: ctx.win });
    return { ok: true, filePath: staged.filePath };
  }
  return { ok: false, error: "主窗口不可用" };
}

/** Conversation link / text sharing for WeChat Desktop (copy text to clipboard + activate WeChat). */
export async function copyTextForWeChat(
  rawOpts: unknown,
): Promise<{ ok: boolean; wechatOpened?: boolean; error?: string }> {
  const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
    title?: unknown;
    url?: unknown;
    text?: unknown;
    openWeChat?: unknown;
  };
  const title = typeof opts.title === "string" ? opts.title.trim() : undefined;
  const url = typeof opts.url === "string" ? opts.url.trim() : undefined;
  const text = typeof opts.text === "string" ? opts.text.trim() : undefined;
  const openWeChat = opts.openWeChat !== false;
  const payload = formatShareTextForWeChat({ title, url, text });
  if (!payload) {
    return { ok: false, error: "没有可分享的内容" };
  }
  clipboard.writeText(payload);
  const wechatOpened = openWeChat ? await activateWeChatApp(process.platform) : false;
  return { ok: true, wechatOpened };
}

/** macOS native ShareMenu for conversation links & text (WeChat share extension, AirDrop, Mail, Messages). */
export function openSystemShareLinkMenu(
  rawOpts: unknown,
  win: BrowserWindow | undefined,
): { ok: boolean; unsupported?: boolean; error?: string } {
  if (process.platform !== "darwin") {
    return { ok: false, unsupported: true, error: "当前系统暂不支持原生系统分享菜单" };
  }
  const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
    title?: unknown;
    url?: unknown;
    text?: unknown;
  };
  const rawUrl = typeof opts.url === "string" ? opts.url.trim() : "";
  const rawTitle = typeof opts.title === "string" ? opts.title.trim() : "";
  const rawText = typeof opts.text === "string" ? opts.text.trim() : "";

  let safeUrl: string | undefined;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        safeUrl = parsed.toString();
      }
    } catch {
      // ignore invalid url
    }
  }
  const texts: string[] = [];
  if (rawText) texts.push(rawText);
  else if (rawTitle && !safeUrl) texts.push(rawTitle);

  if (!safeUrl && texts.length === 0) {
    return { ok: false, error: "没有可分享的链接或内容" };
  }
  if (win && !win.isDestroyed()) {
    const shareMenu = new ShareMenu({
      ...(safeUrl ? { urls: [safeUrl] } : {}),
      ...(texts.length > 0 ? { texts } : {}),
    });
    shareMenu.popup({ window: win });
    return { ok: true };
  }
  return { ok: false, error: "主窗口不可用" };
}

/** Validates policy/symlink safety and starts native OS file drag-out. */
export function performNativeFileDrag(
  event: Electron.IpcMainEvent,
  resolvedPath: string,
  staticDir: string,
): void {
  const policy = managedPolicy();
  if (policy.allowedRoots.length > 0 && !pathAllowed(resolvedPath, policy)) return;
  try {
    if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) return;
    const realPath = realpathSync(resolvedPath);
    if (isSensitiveLocalPath(realPath, process.platform)) return;
    if (policy.allowedRoots.length > 0 && !pathAllowed(realPath, policy)) return;
    const iconPath = join(staticDir, "icon.png");
    const rawIcon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
    const dragIcon = rawIcon.isEmpty() ? rawIcon : rawIcon.resize({ width: 44, height: 44, quality: "best" });
    event.sender.startDrag({ file: realPath, icon: dragIcon });
  } catch {
    // ignore drag errors
  }
}
