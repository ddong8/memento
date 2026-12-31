import { authFetch, isOwnUrl } from "@/lib/api-client";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import {
  getFilenameFromUrl,
  isLocalFilePath,
  resolveMediaUrl,
  resolveRelativeLink,
} from "./media-utils";

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\((<[^>]+>|[^)\s]+)(\s+"[^"]*")?\)/g;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

export function isAuthProtectedMementoMedia(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.startsWith("/api/devices/") || trimmed.startsWith("/api/media/")) {
    return true;
  }
  if (/^https?:\/\//i.test(trimmed) && isOwnUrl(trimmed)) {
    try {
      const p = new URL(trimmed).pathname;
      return p.startsWith("/api/devices/") || p.startsWith("/api/media/");
    } catch (err) {
      logWebDiagIfUnexpected("wechat-images:isAuthProtectedMementoMedia", err);
      return false;
    }
  }
  return false;
}

/**
 * Resolve an image reference inside a workbench Markdown document into a browser-loadable URL.
 * When `baseDir` is known (a real local/device Markdown file), relative paths such as `./assets/fig1.png`
 * are resolved against `baseDir` instead of being hijacked to `/article/fig1.png`.
 */
export function resolveWorkbenchImageUrl(
  rawUrl: string,
  baseDir?: string | null,
  siteOrigin?: string,
): string {
  const clean = rawUrl.trim().replace(/^<|>$/g, "");
  if (!clean) return "";
  if (/^data:image\//i.test(clean)) return clean;

  const origin = (siteOrigin || "").replace(/\/+$/, "");

  if (/^https?:\/\//i.test(clean)) {
    return clean;
  }

  if (baseDir && (isLocalFilePath(clean) || !clean.startsWith("/"))) {
    const absPath = resolveRelativeLink(clean, baseDir);
    if (absPath) {
      return resolveMediaUrl(absPath).playUrl;
    }
  }

  if (isLocalFilePath(clean)) {
    return resolveMediaUrl(clean).playUrl;
  }

  if (clean.startsWith("/article/")) {
    return origin ? `${origin}${clean}` : resolveMediaUrl(clean).playUrl;
  }
  if (/^(?:\.\.?\/)*assets\//.test(clean)) {
    const tail = clean.replace(/^(?:\.\.?\/)*assets\//, "");
    return origin ? `${origin}/article/${tail}` : resolveMediaUrl(clean).playUrl;
  }

  return resolveMediaUrl(clean).playUrl;
}

function guessImageFilename(rawRef: string, mime?: string): string {
  const base = getFilenameFromUrl(rawRef);
  if (IMAGE_EXT_RE.test(base)) return base;
  const ct = (mime || "").toLowerCase();
  if (ct.includes("jpeg") || ct.includes("jpg")) return `${base}.jpg`;
  if (ct.includes("webp")) return `${base}.webp`;
  if (ct.includes("gif")) return `${base}.gif`;
  return `${base}.png`;
}

export async function fetchWorkbenchImageBlob(
  srcUrl: string,
  rawRef?: string,
): Promise<{ blob: Blob; filename: string }> {
  const useAuth =
    srcUrl.startsWith("/") ||
    (/^https?:\/\//i.test(srcUrl) && isOwnUrl(srcUrl));
  const resp = useAuth ? await authFetch(srcUrl) : await fetch(srcUrl);
  if (!resp.ok) {
    throw new Error(`获取图片失败 (HTTP ${resp.status})`);
  }
  const blob = await resp.blob();
  const filename = guessImageFilename(rawRef || srcUrl, blob.type);
  return { blob, filename };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("无法编码图片"));
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

async function uploadBlobToGateway(
  wxApiBase: string,
  blob: Blob,
  filename: string,
  preferHostedUrl: boolean,
): Promise<string> {
  const endpoints = preferHostedUrl
    ? [`${wxApiBase}/api/images/upload`, `${wxApiBase}/api/wechat/upload-image`]
    : [`${wxApiBase}/api/wechat/upload-image`, `${wxApiBase}/api/images/upload`];

  for (const endpoint of endpoints) {
    try {
      const formData = new FormData();
      formData.append("file", blob, filename);
      const res = await fetch(endpoint, { method: "POST", body: formData });
      if (!res.ok) continue;
      const data = (await res.json()) as { success?: boolean; url?: string };
      if (data.success && typeof data.url === "string" && data.url.trim()) {
        return data.url.trim();
      }
    } catch (err) {
      logWebDiagIfUnexpected("wechat-images:uploadBlobToGateway", err);
    }
  }

  return blobToDataUrl(blob);
}

export interface PrepareWeChatImagesOptions {
  wxApiBase: string;
  baseDir?: string | null;
  siteOrigin?: string;
  preferHostedUrl?: boolean;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Scan Markdown for local, relative, or auth-gated Memento images and upload them
 * to the configured WeChat publish gateway so draft creation never loses local pictures.
 */
export async function prepareMarkdownImagesForWeChat(
  markdown: string,
  options: PrepareWeChatImagesOptions,
): Promise<string> {
  const { wxApiBase, baseDir, siteOrigin, preferHostedUrl = false, onProgress } = options;
  const origin = (siteOrigin || "").replace(/\/+$/, "");

  const targets: Array<{ rawToken: string; cleanRef: string; resolvedUrl: string }> = [];
  const seen = new Set<string>();

  for (const match of markdown.matchAll(MARKDOWN_IMAGE_RE)) {
    const rawToken = match[2];
    if (!rawToken || seen.has(rawToken)) continue;
    const cleanRef = rawToken.trim().replace(/^<|>$/g, "");
    if (!cleanRef || /^data:image\//i.test(cleanRef)) continue;

    const isRemotePublic =
      /^https?:\/\//i.test(cleanRef) && !isAuthProtectedMementoMedia(cleanRef);
    if (isRemotePublic) continue;

    // Legacy built-in /article/ or assets/ without a local document folder
    if (!baseDir && (cleanRef.startsWith("/article/") || /^(?:\.\.?\/)*assets\//.test(cleanRef))) {
      continue;
    }

    const needsUpload =
      Boolean(baseDir && !cleanRef.startsWith("/")) ||
      isLocalFilePath(cleanRef) ||
      isAuthProtectedMementoMedia(cleanRef);
    if (!needsUpload) continue;

    const resolvedUrl = resolveWorkbenchImageUrl(cleanRef, baseDir, origin);
    if (!resolvedUrl) continue;

    seen.add(rawToken);
    targets.push({ rawToken, cleanRef, resolvedUrl });
  }

  let output = markdown;

  if (targets.length > 0 && wxApiBase) {
    let done = 0;
    const replacements = new Map<string, string>();
    for (const item of targets) {
      try {
        const { blob, filename } = await fetchWorkbenchImageBlob(item.resolvedUrl, item.cleanRef);
        const uploadedUrl = await uploadBlobToGateway(wxApiBase, blob, filename, preferHostedUrl);
        replacements.set(item.rawToken, uploadedUrl);
      } catch (err) {
        logWebDiagIfUnexpected("wechat-images:prepareMarkdownImagesForWeChat", err);
      } finally {
        done += 1;
        onProgress?.(done, targets.length);
      }
    }

    if (replacements.size > 0) {
      output = output.replace(
        MARKDOWN_IMAGE_RE,
        (full, alt: string, rawToken: string, titleSuffix?: string) => {
          const next = replacements.get(rawToken);
          if (!next) return full;
          return `![${alt}](${next}${titleSuffix || ""})`;
        },
      );
    }
  }

  // Keep backward compatibility for built-in static /article/ docs that have no local baseDir
  if (origin && !baseDir) {
    output = output
      .replace(/\((?:https?:\/\/[^/]+)?(?:\.\/|\.\.\/)?assets\/([^)]+)\)/g, `(${origin}/article/$1)`)
      .replace(/\(\/article\/([^)]+)\)/g, `(${origin}/article/$1)`);
  } else if (origin) {
    output = output.replace(/\(\/article\/([^)]+)\)/g, `(${origin}/article/$1)`);
  }

  return output;
}
