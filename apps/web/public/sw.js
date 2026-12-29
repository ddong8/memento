// Memento PWA Service Worker — High performance cache-first for static assets
const CACHE_NAME = "memento-static-v5";
const MAX_STATIC_CACHE_ENTRIES = 480;
const STATIC_EXTENSIONS = /\.(?:js|css|woff2?|ttf|png|jpe?g|webp|svg|ico)$/i;
const JS_OR_CSS_EXTENSION = /\.(?:js|mjs|css)$/i;
const BYPASS_ICON_PATH = /^\/(?:favicon|apple-touch-icon|memento-artwork|pwa-|notification-badge)/i;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.map((k) => {
          // Only purge outdated static asset caches; explicitly preserve user media caches such as "memento-video-cache-v1".
          if (k !== CACHE_NAME && k.startsWith("memento-static-")) return caches.delete(k);
        })
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (!event || event.origin !== self.location.origin) return;
  const data = event.data;
  if (data && data.type === "memento-clear-static-cache") {
    const replyPort = event.ports && event.ports[0];
    const clearPromise = caches
      .delete(CACHE_NAME)
      .catch(() => false)
      .then((ok) => {
        if (replyPort && typeof replyPort.postMessage === "function") {
          try {
            replyPort.postMessage({ ok: Boolean(ok) });
          } catch {
            // Ignore closed port errors
          }
        }
        return ok;
      });
    if (typeof event.waitUntil === "function") {
      event.waitUntil(clearPromise);
    }
  }
});

async function trimStaticCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length <= MAX_STATIC_CACHE_ENTRIES) return;
    const excess = keys.length - MAX_STATIC_CACHE_ENTRIES;
    await Promise.all(keys.slice(0, excess).map((req) => cache.delete(req)));
  } catch {
    return;
  }
}

function shouldCacheStaticResponse(pathname, response) {
  if (!response || response.status !== 200) return false;
  if (response.type !== "basic" && response.type !== "default") return false;
  if (JS_OR_CSS_EXTENSION.test(pathname)) {
    const contentType = (response.headers && response.headers.get("content-type")) || "";
    if (contentType.toLowerCase().includes("text/html")) return false;
  }
  return true;
}

// Files the page fetches straight from a device over WebRTC (src/lib/p2p.ts): the page holds the data
// channel, so each read is handed to it and its bytes come back as the response (206 for ranges).
function askClient(client, msg) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.onmessage = null;
      try {
        channel.port1.close();
      } catch {
        // Ignore close errors in non-standard environments
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 30000);
    channel.port1.onmessage = (e) => finish(e.data);
    client.postMessage(msg, [channel.port2]);
  });
}

async function directResponse(event, url) {
  const key = url.pathname.split("/")[3] || "";
  const own = event.clientId ? await self.clients.get(event.clientId) : null;
  const clients = own ? [own] : await self.clients.matchAll({ type: "window" });
  for (const client of clients) {
    const res = await askClient(client, { type: "memento-p2p-read", key, range: event.request.headers.get("range") || "" });
    if (!res || res.missing) continue;
    if (res.error) return new Response(res.error, { status: 502 });
    return new Response(res.body, { status: res.status, headers: res.headers });
  }
  return new Response("direct transfer gone", { status: 404 });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (url.origin === self.location.origin && url.pathname.startsWith("/p2p/media/")) {
    event.respondWith(directResponse(event, url));
    return;
  }

  // 1. Strict Bypass: Never cache API endpoints, SSE streams, favicons, or non-GET requests
  if (
    event.request.method !== "GET" ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/auth/") ||
    BYPASS_ICON_PATH.test(url.pathname) ||
    url.protocol.startsWith("chrome-extension")
  ) {
    return;
  }

  // 2. Cache-First strictly for same-origin content-hashed Next.js build assets (/_next/static/)
  if (url.origin === self.location.origin && url.pathname.startsWith("/_next/static/")) {
    event.respondWith(
      caches
        .match(event.request)
        .then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((response) => {
            if (url.origin === self.location.origin && shouldCacheStaticResponse(url.pathname, response)) {
              const clone = response.clone();
              const writePromise = caches
                .open(CACHE_NAME)
                .then((cache) => cache.put(event.request, clone).then(() => trimStaticCache(cache)))
                .catch(() => undefined);
              if (typeof event.waitUntil === "function") event.waitUntil(writePromise);
            }
            return response;
          });
        })
        .catch(() => Response.error())
    );
    return;
  }

  // 3. Stale-While-Revalidate strictly for same-origin unhashed public static assets (images, QR codes, fonts, etc.)
  // so updated assets refresh in the background without requiring manual cache version bumps, while
  // cross-origin static resources bypass SW interception entirely.
  if (url.origin === self.location.origin && STATIC_EXTENSIONS.test(url.pathname)) {
    event.respondWith(
      caches
        .match(event.request)
        .then((cached) => {
          const networkPromise = fetch(event.request)
            .then((response) => {
              if (url.origin === self.location.origin && shouldCacheStaticResponse(url.pathname, response)) {
                const clone = response.clone();
                const writePromise = caches
                  .open(CACHE_NAME)
                  .then((cache) => cache.put(event.request, clone).then(() => trimStaticCache(cache)))
                  .catch(() => undefined);
                if (typeof event.waitUntil === "function") event.waitUntil(writePromise);
              }
              return response;
            })
            .catch(() => (cached ? cached : Response.error()));

          if (cached) {
            if (typeof event.waitUntil === "function") event.waitUntil(networkPromise);
            return cached;
          }
          return networkPromise;
        })
        .catch(() => Response.error())
    );
  }
});
