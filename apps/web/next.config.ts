import path from "node:path";
import type { NextConfig } from "next";

// The repo is an npm workspace: dependencies (and @memento/core) live in the
// root node_modules, so tracing and bundling start from the repo root.
const repoRoot = path.join(__dirname, "../..");

// Lightweight stub used to drop Mermaid's unused ELK (~1.45 MB) & Cytoscape (~630+ KB) layout chunks.
const emptyMermaidLayoutRel = "./src/lib/empty-mermaid-layout.ts";
const emptyMermaidLayoutAbs = path.join(__dirname, "src/lib/empty-mermaid-layout.ts");
const mermaidLayoutAliases = {
  "@mermaid-js/layout-elk": emptyMermaidLayoutRel,
  elkjs: emptyMermaidLayoutRel,
  "elkjs/lib/elk.bundled.js": emptyMermaidLayoutRel,
  cytoscape: emptyMermaidLayoutRel,
  "cytoscape-cose-bilkent": emptyMermaidLayoutRel,
  "cytoscape-fcose": emptyMermaidLayoutRel,
};

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: repoRoot,
  outputFileTracingExcludes: {
    "*": [
      "node_modules/sharp/**",
      "node_modules/@img/**",
      "**/node_modules/sharp/**",
      "**/node_modules/@img/**",
      "../../node_modules/sharp/**",
      "../../node_modules/@img/**",
      "**/next/dist/server/capsize-font-metrics.json",
      "node_modules/next/dist/server/capsize-font-metrics.json",
      "../../node_modules/next/dist/server/capsize-font-metrics.json",
    ],
    "next-server": [
      "node_modules/sharp/**",
      "node_modules/@img/**",
      "**/node_modules/sharp/**",
      "**/node_modules/@img/**",
      "../../node_modules/sharp/**",
      "../../node_modules/@img/**",
      "**/next/dist/server/capsize-font-metrics.json",
      "node_modules/next/dist/server/capsize-font-metrics.json",
      "../../node_modules/next/dist/server/capsize-font-metrics.json",
    ],
  },
  images: { unoptimized: true },
  turbopack: {
    root: repoRoot,
    resolveAlias: mermaidLayoutAliases,
  },
  webpack(config) {
    config.resolve = config.resolve || {};
    config.resolve.alias = {
      ...(config.resolve.alias || {}),
      "@mermaid-js/layout-elk": emptyMermaidLayoutAbs,
      elkjs: emptyMermaidLayoutAbs,
      "elkjs/lib/elk.bundled.js": emptyMermaidLayoutAbs,
      cytoscape: emptyMermaidLayoutAbs,
      "cytoscape-cose-bilkent": emptyMermaidLayoutAbs,
      "cytoscape-fcose": emptyMermaidLayoutAbs,
    };
    return config;
  },
  compress: true,
  poweredByHeader: false,
  compiler: {
    removeConsole: process.env.NODE_ENV === "production" ? { exclude: ["error", "warn"] } : false,
  },
  // The image build passes the commit (apps/web/Dockerfile); elsewhere Next picks a random id
  generateBuildId: async () => process.env.GIT_SHA || null,
  // The same id for the page itself and /build-id: open windows reload when they differ (src/lib/build-update.ts)
  env: { MEMENTO_BUILD_ID: process.env.GIT_SHA || "" },
  experimental: {
    optimizePackageImports: ["three", "highlight.js"],
  },
  async headers() {
    // Baseline security headers applied to every route: block clickjacking/framing,
    // MIME sniffing, overly broad referrer leaks, and unsolicited sensor access.
    // Report-Only CSP audits document-level resource origins without risking runtime breakage
    // across desktop (memento-media://), LAN standalone, and Office Online embeds.
    const reportOnlyCsp = [
      "default-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "img-src 'self' data: blob: memento-media: https: http:",
      "media-src 'self' data: blob: memento-media: https: http:",
      "font-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "worker-src 'self' blob:",
      "connect-src 'self' https: http: ws: wss: memento-media: blob: data:",
      "frame-src 'self' https://view.officeapps.live.com blob: data: memento-media:",
    ].join("; ");
    const securityHeaders = [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "Content-Security-Policy-Report-Only", value: reportOnlyCsp },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" },
    ];
    // Prevent iOS WKWebView (NSURLCache) and Electron HTTP caches from serving stale HTML
    // referencing deleted chunk hashes after a web rollout, while leaving `/_next/static/*`
    // content-hashed chunks immutable.
    const noCache = [{ key: "Cache-Control", value: "no-cache, must-revalidate" }];
    // Service worker and PWA manifest must always be fetched fresh from origin so SW updates
    // and manifest icon/scope changes propagate immediately.
    const noStore = [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }];
    // Public static media assets (landing previews, 3D models, promo poster) benefit from 7-day
    // browser/CDN caching with 1-day stale-while-revalidate.
    const staticAssetCache = [
      { key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=86400" },
    ];
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/sw.js", headers: noStore },
      { source: "/manifest.json", headers: noStore },
      { source: "/landing/:path*", headers: staticAssetCache },
      { source: "/models/:path*", headers: staticAssetCache },
      { source: "/promo-poster.:ext*", headers: staticAssetCache },
      { source: "/", headers: noCache },
      { source: "/ask", headers: noCache },
      { source: "/ask/:path*", headers: noCache },
      { source: "/artifacts/:path*", headers: noCache },
      { source: "/auth/:path*", headers: noCache },
      { source: "/collector", headers: noCache },
      { source: "/conversations/:path*", headers: noCache },
      { source: "/documents/:path*", headers: noCache },
      { source: "/s/:path*", headers: noCache },
      { source: "/memory", headers: noCache },
      { source: "/memory/:path*", headers: noCache },
      { source: "/projects", headers: noCache },
      { source: "/projects/:path*", headers: noCache },
      { source: "/daily", headers: noCache },
      { source: "/daily/:path*", headers: noCache },
      { source: "/inbox", headers: noCache },
      { source: "/profile", headers: noCache },
      { source: "/skills", headers: noCache },
      { source: "/plans", headers: noCache },
      { source: "/plans/:path*", headers: noCache },
      { source: "/tasks", headers: noCache },
      { source: "/tasks/:path*", headers: noCache },
      { source: "/search", headers: noCache },
      { source: "/status", headers: noCache },
      { source: "/devices", headers: noCache },
      { source: "/devices/:path*", headers: noCache },
      { source: "/admin", headers: noCache },
      { source: "/app", headers: noCache },
      { source: "/studio", headers: noCache },
      { source: "/plugins", headers: noCache },
      { source: "/privacy", headers: noCache },
      { source: "/support", headers: noCache },
      { source: "/tools", headers: noCache },
      { source: "/tools/:path*", headers: noCache },
    ];
  },
  async redirects() {
    return [
      {
        source: "/artifacts/deployment-guide.md",
        has: [
          {
            type: "header",
            key: "accept",
            value: "(.*text/html.*)",
          },
        ],
        destination: "/artifacts/deployment-guide.html",
        permanent: false,
      },
    ];
  },
};

export default nextConfig;
