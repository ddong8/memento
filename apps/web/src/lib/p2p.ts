/**
 * Fetches a device's files straight from it over WebRTC instead of through the server, whose public
 * entry is a few Mbps: on the same LAN that runs at LAN speed, elsewhere it connects over IPv6 or a
 * punched NAT. The server only finds the device (files/locate) and relays the offer and answer. The
 * service worker (public/sw.js) hands /p2p/media/… requests to this page, which reads the range on the
 * data channel, so <video> streams and seeks as usual. Any failure leaves the page on the stream URL.
 */
import { authFetch, getApiBase } from "./api-client";
import { LruMap } from "./lru-map";
import { _getToken, isPublicSharePathname } from "./server-endpoint";

const CONNECT_BUDGET_MS = 4000;
const SESSION_TIMEOUT_MS = 8000;
const READ_TIMEOUT_MS = 18_000;
const FAILED_TTL_MS = 5 * 60_000;
const MAX_RANGE = 2 * 1024 * 1024;
const MAX_WHOLE = 32 * 1024 * 1024;
const MAX_MEDIA_ENTRIES = 128;

interface Pending {
  chunks: Uint8Array[];
  resolve: (bytes: Uint8Array) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  resetTimer: () => void;
}

interface Session {
  dc: RTCDataChannel;
  nextId: number;
  pending: Map<number, Pending>;
}

interface DirectMedia {
  device: string;
  path: string;
  size: number;
  mime: string;
}

const sessions = new Map<string, Promise<Session>>();
const failedAt = new Map<string, number>();
const media = new LruMap<string, DirectMedia>(MAX_MEDIA_ENTRIES);
let listening = false;

const MIME: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", pdf: "application/pdf",
};

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out")), Math.max(0, ms));
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });
}

interface Located {
  device: string;
  path: string;
  size: number;
  filename: string;
  session: Session;
}

/**
 * The device holding the file behind a /api/devices/…/files/stream URL, with a direct connection to it
 * open, or null (the server has the file itself, no direct path, or it failed recently).
 */
async function locate(streamUrl: string): Promise<Located | null> {
  if (typeof window === "undefined" || typeof RTCPeerConnection === "undefined") return null;
  // /api/devices/:id/files/locate requires an authenticated owner session; never probe it
  // anonymously, on public share pages (/s/*), or for share-signed device file URLs.
  if (isPublicSharePathname() || !_getToken()) return null;
  let url: URL;
  try {
    url = new URL(streamUrl, window.location.href);
  } catch {
    return null;
  }
  if (url.searchParams.has("share_token") || url.searchParams.has("file_sig")) return null;
  const m = /\/api\/devices\/([^/]+)\/files\/stream(?:\/([^/?]+))?$/.exec(url.pathname);
  const path = url.searchParams.get("path");
  if (!m || !path) return null;
  const filename = decodeURIComponent(m[2] || path.split(/[\\/]/).pop() || "file");
  const deadline = Date.now() + CONNECT_BUDGET_MS;
  let device = "";
  const locateCtrl = new AbortController();
  const locateTimer = setTimeout(() => locateCtrl.abort(new Error("timed out")), CONNECT_BUDGET_MS);
  try {
    const res = await authFetch(`${getApiBase()}/api/devices/${m[1]}/files/locate?path=${encodeURIComponent(path)}`, {
      signal: locateCtrl.signal,
    });
    clearTimeout(locateTimer);
    if (!res.ok) return null;
    const loc = (await res.json()) as { local?: boolean; device?: string; size?: number; ice_servers?: string[] };
    if (loc.local || !loc.device || !loc.size) return null;
    device = loc.device;
    if (Date.now() - (failedAt.get(device) ?? 0) < FAILED_TTL_MS) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("timed out");
    const s = await withTimeout(session(device, loc.ice_servers ?? [], remaining), remaining);
    return { device, path, size: loc.size, filename, session: s };
  } catch {
    clearTimeout(locateTimer);
    if (device) failedAt.set(device, Date.now());
    return null;
  }
}

/**
 * A /p2p/media/… URL serving the same file as `streamUrl` (a /api/devices/…/files/stream URL) straight
 * from the device, or null when that isn't possible here and now (no service worker in control, the
 * server has the file itself, no direct path to the device, or it failed recently).
 */
export async function directMediaUrl(streamUrl: string): Promise<string | null> {
  if (typeof navigator === "undefined" || !navigator.serviceWorker?.controller) return null;
  const loc = await locate(streamUrl);
  if (!loc) return null;
  listen();
  const key = crypto.randomUUID();
  const ext = loc.filename.split(".").pop()?.toLowerCase() ?? "";
  media.set(key, { device: loc.device, path: loc.path, size: loc.size, mime: MIME[ext] ?? "application/octet-stream" });
  return `/p2p/media/${key}/${encodeURIComponent(loc.filename)}`;
}

/** Bigger files than this aren't read whole into the page (they're downloads, not previews). */
const MAX_FETCH = 256 * 1024 * 1024;
/** The device reads at most 16 MB per request. */
const FETCH_PIECE = 8 * 1024 * 1024;

/**
 * The whole file behind a stream URL straight from its device over WebRTC (no service worker needed),
 * or null when there's no direct path or it broke off: the caller then fetches it through the server.
 * For what the workbench reads into the page: Markdown, text, tables, Word/PowerPoint/Excel.
 */
export async function directFetch(streamUrl: string, maxBytes = MAX_FETCH): Promise<Uint8Array | null> {
  const loc = await locate(streamUrl);
  if (!loc || loc.size > maxBytes) return null;
  try {
    const out = new Uint8Array(loc.size);
    for (let at = 0; at < loc.size; ) {
      const end = Math.min(loc.size, at + FETCH_PIECE) - 1;
      const piece = await read(loc.session, loc.path, at, end);
      if (!piece.byteLength) throw new Error("short read");
      out.set(piece.subarray(0, Math.min(piece.byteLength, loc.size - at)), at);
      at += piece.byteLength;
    }
    return out;
  } catch {
    failedAt.set(loc.device, Date.now());
    return null;
  }
}

/**
 * Whether a resolved workbench file is worth trying directly: it comes through the server's relay
 * (the browser; the desktop app for another device's file). A file the desktop app reads off its own
 * disk is quicker still that way.
 */
export function viaRelay(r: { playUrl: string; relayUrl?: string | null }): r is { playUrl: string; relayUrl: string } {
  if (!r.relayUrl || !r.relayUrl.includes("/files/stream") || r.playUrl !== r.relayUrl) return false;
  if (/(?:^|[?&])(?:share_token|file_sig)=/.test(r.relayUrl)) return false;
  if (typeof window !== "undefined" && (isPublicSharePathname() || !_getToken())) return false;
  return true;
}

/** The direct path to a device broke mid-play: don't try it again for a while. */
export function markDirectFailed(directUrl: string): void {
  const key = directUrl.split("/")[3] ?? "";
  const m = media.get(key);
  if (m) failedAt.set(m.device, Date.now());
}

function session(device: string, iceServers: string[], timeoutMs = SESSION_TIMEOUT_MS): Promise<Session> {
  const existing = sessions.get(device);
  if (existing) return existing;
  const ctrl = new AbortController();
  const budget = Math.max(1, Math.min(SESSION_TIMEOUT_MS, timeoutMs));
  const timer = setTimeout(() => ctrl.abort(new Error("timed out")), budget);
  const p = connect(device, iceServers, ctrl.signal).finally(() => clearTimeout(timer));
  sessions.set(device, p);
  p.catch(() => {
    if (sessions.get(device) === p) sessions.delete(device);
  });
  return p;
}

async function connect(device: string, iceServers: string[], signal?: AbortSignal): Promise<Session> {
  if (signal?.aborted) throw new Error("timed out");
  const pc = new RTCPeerConnection({ iceServers: iceServers.map((urls) => ({ urls })) });
  const dc = pc.createDataChannel("files", { ordered: true });
  dc.binaryType = "arraybuffer";
  const s: Session = { dc, nextId: 1, pending: new Map() };
  const drop = () => {
    sessions.delete(device);
    for (const w of s.pending.values()) {
      clearTimeout(w.timer);
      w.reject(new Error("direct connection closed"));
    }
    s.pending.clear();
  };
  dc.onmessage = (e) => onMessage(s, e.data);
  dc.onclose = drop;
  dc.onerror = drop;

  const onAbort = () => {
    drop();
    pc.close();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  // Don't leave a half-open connection behind when no path came up in time
  const giveUp = setTimeout(() => {
    if (dc.readyState !== "open") {
      drop();
      pc.close();
    }
  }, SESSION_TIMEOUT_MS);
  dc.addEventListener("open", () => clearTimeout(giveUp), { once: true });
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      drop();
      pc.close();
    }
  };
  try {
    await pc.setLocalDescription(await pc.createOffer());
    if (signal?.aborted) throw new Error("timed out");
    // Send every candidate at once (LAN, IPv6, STUN-mapped): one round trip through the server
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("timed out"));
      if (pc.iceGatheringState === "complete") return resolve();
      const cleanup = () => {
        clearTimeout(t);
        pc.removeEventListener("icegatheringstatechange", onIce);
        signal?.removeEventListener("abort", onIceAbort);
      };
      const onIce = () => {
        if (pc.iceGatheringState === "complete") {
          cleanup();
          resolve();
        }
      };
      const onIceAbort = () => {
        cleanup();
        reject(new Error("timed out"));
      };
      const t = setTimeout(() => {
        cleanup();
        resolve();
      }, 2500);
      pc.addEventListener("icegatheringstatechange", onIce);
      signal?.addEventListener("abort", onIceAbort, { once: true });
    });
    if (signal?.aborted) throw new Error("timed out");
    const res = await authFetch(`${getApiBase()}/api/devices/${encodeURIComponent(device)}/p2p/offer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sdp: pc.localDescription?.sdp ?? "" }),
      signal,
    });
    if (!res.ok) throw new Error(`device declined (${res.status})`);
    const { sdp } = (await res.json()) as { sdp: string };
    if (signal?.aborted) throw new Error("timed out");
    await pc.setRemoteDescription({ type: "answer", sdp });
    if (dc.readyState !== "open") {
      if (
        signal?.aborted ||
        dc.readyState === "closing" ||
        dc.readyState === "closed" ||
        pc.connectionState === "failed" ||
        pc.connectionState === "closed"
      ) {
        throw new Error("direct connection closed");
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          dc.removeEventListener("open", onOpen);
          dc.removeEventListener("close", onFail);
          dc.removeEventListener("error", onFail);
          pc.removeEventListener("connectionstatechange", onPcState);
          signal?.removeEventListener("abort", onFail);
        };
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onFail = () => {
          cleanup();
          reject(new Error(signal?.aborted ? "timed out" : "direct connection closed"));
        };
        const onPcState = () => {
          if (pc.connectionState === "failed" || pc.connectionState === "closed") {
            onFail();
          }
        };
        dc.addEventListener("open", onOpen);
        dc.addEventListener("close", onFail);
        dc.addEventListener("error", onFail);
        pc.addEventListener("connectionstatechange", onPcState);
        signal?.addEventListener("abort", onFail, { once: true });
      });
    }
    if (signal?.aborted) throw new Error("timed out");
    clearTimeout(giveUp);
    signal?.removeEventListener("abort", onAbort);
    return s;
  } catch (e) {
    clearTimeout(giveUp);
    signal?.removeEventListener("abort", onAbort);
    drop();
    pc.close();
    throw e;
  }
}

function onMessage(s: Session, data: unknown): void {
  if (typeof data === "string") {
    let msg: { id?: number; done?: boolean; error?: string };
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    const w = s.pending.get(Number(msg.id));
    if (!w) return;
    clearTimeout(w.timer);
    s.pending.delete(Number(msg.id));
    if (msg.error) w.reject(new Error(msg.error));
    else {
      const total = w.chunks.reduce((n, c) => n + c.byteLength, 0);
      const out = new Uint8Array(total);
      let at = 0;
      for (const c of w.chunks) {
        out.set(c, at);
        at += c.byteLength;
      }
      w.resolve(out);
    }
    return;
  }
  if (data instanceof ArrayBuffer && data.byteLength >= 4) {
    const id = new DataView(data).getUint32(0);
    const w = s.pending.get(id);
    if (w) {
      w.chunks.push(new Uint8Array(data, 4));
      w.resetTimer();
    }
  }
}

function read(s: Session, path: string, start: number, end: number): Promise<Uint8Array> {
  if (s.dc.readyState !== "open") {
    return Promise.reject(new Error("direct connection closed"));
  }
  const id = s.nextId++;
  return new Promise((resolve, reject) => {
    const onTimeout = () => {
      const entry = s.pending.get(id);
      if (!entry) return;
      s.pending.delete(id);
      entry.chunks.length = 0;
      reject(new Error("direct read timed out"));
    };
    const pending: Pending = {
      chunks: [],
      resolve,
      reject,
      timer: setTimeout(onTimeout, READ_TIMEOUT_MS),
      resetTimer: () => {
        clearTimeout(pending.timer);
        pending.timer = setTimeout(onTimeout, READ_TIMEOUT_MS);
      },
    };
    s.pending.set(id, pending);
    try {
      s.dc.send(JSON.stringify({ id, op: "read", path, start, end }));
    } catch (err) {
      clearTimeout(pending.timer);
      s.pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/** Answers the service worker's reads for /p2p/media/… with bytes from the device. */
function listen(): void {
  if (listening || !navigator.serviceWorker) return;
  listening = true;
  navigator.serviceWorker.addEventListener("message", (ev: MessageEvent) => {
    const msg = ev.data as { type?: string; key?: string; range?: string } | null;
    const port = ev.ports[0];
    if (!msg || msg.type !== "memento-p2p-read" || !port) return;
    const m = media.get(msg.key ?? "");
    if (!m) return port.postMessage({ missing: true });
    serve(m, msg.range ?? "").then(
      (r) => port.postMessage(r, [r.body]),
      (e: Error) => port.postMessage({ error: e.message }),
    );
  });
  // A listener added this way only gets messages once they're started
  navigator.serviceWorker.startMessages();
}

async function serve(m: DirectMedia, range: string): Promise<{ status: number; headers: Record<string, string>; body: ArrayBuffer }> {
  const s = await sessions.get(m.device);
  if (!s) throw new Error("no direct connection");
  const r = /bytes=(\d*)-(\d*)/.exec(range);
  let start = 0;
  let end = m.size - 1;
  if (r?.[1]) {
    start = Number(r[1]);
    if (r[2]) end = Number(r[2]);
  } else if (r?.[2]) {
    const suffix = Number(r[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return {
        status: 416,
        headers: { "Content-Range": `bytes */${m.size}` },
        body: new ArrayBuffer(0),
      };
    }
    start = Math.max(0, m.size - suffix);
  }
  if (m.size <= 0 || !Number.isFinite(start) || !Number.isFinite(end) || start >= m.size || end < start) {
    return {
      status: 416,
      headers: { "Content-Range": `bytes */${m.size}` },
      body: new ArrayBuffer(0),
    };
  }
  // A whole small file in one 200; otherwise ranges of up to 2 MB, which <video> keeps asking for
  const whole = !r && m.size <= MAX_WHOLE;
  if (!whole) end = Math.min(end, start + MAX_RANGE - 1, m.size - 1);
  const bytes = await read(s, m.path, start, end);
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  if (!whole && body.byteLength === 0) {
    throw new Error("short read");
  }
  const headers: Record<string, string> = {
    "Content-Type": m.mime,
    "Accept-Ranges": "bytes",
    "Content-Length": String(body.byteLength),
  };
  if (whole) return { status: 200, headers, body };
  headers["Content-Range"] = `bytes ${start}-${start + body.byteLength - 1}/${m.size}`;
  return { status: 206, headers, body };
}

/** Reset module-level P2P state for deterministic unit tests. */
export function resetP2pStateForTests(): void {
  sessions.clear();
  failedAt.clear();
  media.clear();
  listening = false;
}

/** Inspect bounded media registry size in unit tests. */
export function getDirectMediaCacheSizeForTests(): number {
  return media.size;
}
