import { net, protocol } from "electron";
import { createReadStream, realpathSync, statSync } from "node:fs";
import { managedPolicy, pathAllowed } from "@memento/daemon";
import {
  authorizeMementoMediaRequest,
  buildMediaCorsHeaders,
  getMediaMimeType,
  mediaRemoteUrl,
  parseByteRange,
  parseMementoMediaFilePath,
  isSensitiveLocalPath,
} from "./helpers";
import { nodeReadableToWebStream } from "./media-and-notify";

const MEDIA_ALLOW_METHODS = "GET, HEAD, OPTIONS";
const MEDIA_ALLOW_HEADERS = "Range, If-Range, If-None-Match, Content-Type, Authorization";

/**
 * Registers the privileged `memento-media://` scheme before `app.whenReady()`.
 */
export function registerMementoMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "memento-media",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true,
        corsEnabled: true,
      },
    },
  ]);
}

/**
 * A `memento-media://` request answered from the server relay: ranges and revalidation pass through,
 * and so do the relay's status (206, 304, 404...) and headers.
 */
export async function proxyMedia(request: Request, remote: string, corsOrigin: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const h of ["range", "if-range", "if-none-match"]) {
    const v = request.headers.get(h);
    if (v) headers[h] = v;
  }
  try {
    const res = await net.fetch(remote, { method: request.method === "HEAD" ? "HEAD" : "GET", headers });
    const out = new Headers(res.headers);
    out.delete("access-control-allow-origin");
    if (corsOrigin) {
      out.set("Access-Control-Allow-Origin", corsOrigin);
      out.set("Vary", "Origin");
    }
    if (out.has("content-encoding")) {
      // net.fetch has already decoded the body, so its encoding and length no longer apply
      out.delete("content-encoding");
      out.delete("content-length");
    }
    const bodyless = request.method === "HEAD" || res.status === 204 || res.status === 304;
    return new Response(bodyless ? null : res.body, { status: res.status, statusText: res.statusText, headers: out });
  } catch (err) {
    return new Response(`Media relay failed: ${String(err)}`, {
      status: 502,
      headers: buildMediaCorsHeaders(corsOrigin),
    });
  }
}

export interface MediaProtocolDeps {
  getAllowedOrigins: () => string[];
  getCurrentWindowUrl: () => string | undefined;
}

/**
 * Enables the local media stream handler with strict origin/path security,
 * HTTP 206 Range streaming, and origin-scoped CORS.
 */
export function registerMementoMediaProtocol(deps: MediaProtocolDeps): void {
  protocol.handle("memento-media", async (request) => {
    const allowedOrigins = deps.getAllowedOrigins();
    const auth = authorizeMementoMediaRequest({
      originHeader: request.headers.get("origin"),
      refererHeader: request.headers.get("referer"),
      allowedOrigins,
      currentWindowUrl: deps.getCurrentWindowUrl(),
    });
    if (!auth.allowed) {
      return new Response("Forbidden", { status: 403 });
    }
    const corsHeaders = (extra: Record<string, string> = {}) => buildMediaCorsHeaders(auth.corsOrigin, extra);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders({
          "Access-Control-Allow-Methods": MEDIA_ALLOW_METHODS,
          "Access-Control-Allow-Headers": MEDIA_ALLOW_HEADERS,
        }),
      });
    }

    // Not on this computer: from the device that has it, through the server relay the page named
    const missing = (why: string) => {
      const remote = mediaRemoteUrl(request.url, allowedOrigins);
      if (remote) return proxyMedia(request, remote, auth.corsOrigin);
      return new Response(why, {
        status: 404,
        headers: corsHeaders(),
      });
    };

    try {
      const filePath = parseMementoMediaFilePath(request.url, process.platform);
      if (!filePath || isSensitiveLocalPath(filePath, process.platform)) {
        return new Response("Forbidden", { status: 403, headers: corsHeaders() });
      }
      const policy = managedPolicy();
      if (policy.allowedRoots.length > 0 && !pathAllowed(filePath, policy)) {
        return new Response("Forbidden", { status: 403, headers: corsHeaders() });
      }
      const st = statSync(filePath, { throwIfNoEntry: false });
      if (!st?.isFile()) {
        return missing(st ? "Not a file" : `Media not found: ${filePath}`);
      }
      const realPath = realpathSync(filePath);
      if (isSensitiveLocalPath(realPath, process.platform) || (policy.allowedRoots.length > 0 && !pathAllowed(realPath, policy))) {
        return new Response("Forbidden", { status: 403, headers: corsHeaders() });
      }
      const fileSize = st.size;
      const mimeType = getMediaMimeType(realPath);

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: corsHeaders({
            "Accept-Ranges": "bytes",
            "Content-Length": fileSize.toString(),
            "Content-Type": mimeType,
            "Access-Control-Allow-Methods": MEDIA_ALLOW_METHODS,
            "Access-Control-Allow-Headers": MEDIA_ALLOW_HEADERS,
          }),
        });
      }

      const range = parseByteRange(request.headers.get("range"), fileSize);
      if (range) {
        if (range === "unsatisfiable") {
          return new Response(null, {
            status: 416,
            statusText: "Range Not Satisfiable",
            headers: corsHeaders({
              "Content-Range": `bytes */${fileSize}`,
            }),
          });
        }

        const { start, end } = range;
        const chunkSize = end - start + 1;
        const stream = createReadStream(realPath, { start, end });
        const webStream = nodeReadableToWebStream(stream);

        return new Response(webStream, {
          status: 206,
          statusText: "Partial Content",
          headers: corsHeaders({
            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": chunkSize.toString(),
            "Content-Type": mimeType,
            "Access-Control-Allow-Methods": MEDIA_ALLOW_METHODS,
            "Access-Control-Allow-Headers": MEDIA_ALLOW_HEADERS,
          }),
        });
      }

      // Full file streaming
      const stream = createReadStream(realPath);
      const webStream = nodeReadableToWebStream(stream);

      return new Response(webStream, {
        status: 200,
        headers: corsHeaders({
          "Accept-Ranges": "bytes",
          "Content-Length": fileSize.toString(),
          "Content-Type": mimeType,
          "Access-Control-Allow-Methods": MEDIA_ALLOW_METHODS,
          "Access-Control-Allow-Headers": MEDIA_ALLOW_HEADERS,
        }),
      });
    } catch (err) {
      return missing("Media not found: " + String(err));
    }
  });
}
