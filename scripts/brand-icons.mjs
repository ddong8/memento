// Single-source generator for all Memento brand icons across Desktop (macOS 26 .icon, Windows .ico,
// Linux .png, tray templates), Mobile (iOS Light/Dark/Tinted, Android adaptive & notification),
// and Web (favicons, apple-touch-icon, PWA any/maskable, notification badge, MediaSession artwork).
//   node scripts/brand-icons.mjs
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// Double-sparkles glyph paths in 24x24 coordinate space:
//   Main star:  x in [6..18], y in [3..15]
//   Small star: x in [16..22], y in [14..20]
// Combined optical center is (14, 11.5) — NOT (12, 12).
const GLYPH_CX = 14;
const GLYPH_CY = 11.5;
const APPLE_SQUIRCLE_RX_RATIO = 0.225;

const auroraDefs = (id = "g") => `
  <defs>
    <linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#7C3AED"/>
      <stop offset="55%" stop-color="#EC4899"/>
      <stop offset="100%" stop-color="#06B6D4"/>
    </linearGradient>
  </defs>`;

const sparkles = (cx, cy, scale = 1.4, strokeColor = "#ffffff", strokeWidth = 2) => `
  <g transform="translate(${cx}, ${cy}) scale(${scale}) translate(${-GLYPH_CX}, ${-GLYPH_CY})" fill="none" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z"/>
    <path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z"/>
  </g>`;

/** Rounded squircle mark inside a 64x64 transparent canvas with `pad` margin on each side. */
const rounded = (pad, strokeWidth = 2) => {
  const size = 64 - pad * 2;
  const rx = +(size * APPLE_SQUIRCLE_RX_RATIO).toFixed(2);
  const scale = +((size / 60) * 1.4).toFixed(4);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${auroraDefs()}<rect x="${pad}" y="${pad}" width="${size}" height="${size}" rx="${rx}" fill="url(#g)"/>${sparkles(32, 32, scale, "#ffffff", strokeWidth)}</svg>`;
};

/** Full-bleed square (iOS AppIcon, apple-touch-icon, PWA maskable icon — OS applies the mask). */
const square = (scale = 1.42) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${auroraDefs()}<rect width="64" height="64" fill="url(#g)"/>${sparkles(32, 32, scale)}</svg>`;

/** iOS 18+/26 Dark Mode AppIcon: transparent canvas + luminous Aurora-stroked optically centered sparkles. */
const iosDark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="gdark" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#A78BFA"/>
      <stop offset="52%" stop-color="#F472B6"/>
      <stop offset="100%" stop-color="#22D3EE"/>
    </linearGradient>
  </defs>
  ${sparkles(32, 32, 1.42, "url(#gdark)", 2.1)}
</svg>`;

/** iOS 18+/26 Tinted Mode AppIcon: opaque dark grayscale background + crisp pure white sparkles. */
const iosTinted = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" fill="#121216"/>
  ${sparkles(32, 32, 1.42, "#ffffff", 2.1)}
</svg>`;

/** Android adaptive icon layers (108dp canvas, 66dp safe circle = 61.1%). */
const androidBg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${auroraDefs()}<rect width="64" height="64" fill="url(#g)"/></svg>`;
// 18 * 1.58 = 28.44 / 64 = 44.4% width (centered inside the 61.1% safe circle with generous breathing room)
const androidFg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${sparkles(32, 32, 1.58, "#ffffff", 2)}</svg>`;
const androidMono = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${sparkles(32, 32, 1.58, "#ffffff", 2)}</svg>`;

/** Transparent pure-white monochrome silhouette for Android status bar & Web Notification badge. */
const notificationBadgeSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <g transform="translate(32, 32) scale(2.35) translate(${-GLYPH_CX}, ${-GLYPH_CY})" stroke="#ffffff" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z" fill="none" stroke-width="2.2"/>
    <path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z" fill="#ffffff" stroke-width="1"/>
  </g>
</svg>`;

/**
 * macOS HIG 18x18pt native menu bar Template icon (@1x 18x18, @2x 36x36):
 * hollow main star + solid small star in pure black on transparent alpha so the iconic four-point
 * hollow center stays sharp on Retina menu bars without collapsing into a solid blob.
 */
const trayTemplateSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18">
  <g transform="translate(9, 9) scale(0.76) translate(${-GLYPH_CX}, ${-GLYPH_CY})" stroke="#000000" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z" fill="none" stroke-width="2.1"/>
    <path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z" fill="#000000" stroke-width="1"/>
  </g>
</svg>`;

/**
 * Lock Screen / MediaSession audio cover artwork (512x512 & 192x192):
 * Opaque deep obsidian canvas (no white corners on iOS Lock Screen) + subtle acoustic rings +
 * well-proportioned centered rounded Memento emblem (~43% width) so lock screen controls look
 * like a refined album cover instead of an oversized, boxy full-bleed square icon.
 */
const mediaArtworkSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <radialGradient id="artBg" cx="50%" cy="46%" r="65%">
      <stop offset="0%" stop-color="#1D1833"/>
      <stop offset="55%" stop-color="#121022"/>
      <stop offset="100%" stop-color="#0B0A14"/>
    </radialGradient>
    <linearGradient id="artEmblem" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#7C3AED"/>
      <stop offset="55%" stop-color="#EC4899"/>
      <stop offset="100%" stop-color="#06B6D4"/>
    </linearGradient>
    <filter id="artShadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="14" stdDeviation="20" flood-color="#000000" flood-opacity="0.45"/>
    </filter>
  </defs>
  <rect width="512" height="512" fill="url(#artBg)"/>
  <circle cx="256" cy="256" r="154" fill="none" stroke="#FFFFFF" stroke-opacity="0.06" stroke-width="1.5"/>
  <circle cx="256" cy="256" r="192" fill="none" stroke="#FFFFFF" stroke-opacity="0.045" stroke-width="1.5"/>
  <circle cx="256" cy="256" r="230" fill="none" stroke="#FFFFFF" stroke-opacity="0.03" stroke-width="1.5"/>
  <g filter="url(#artShadow)">
    <rect x="146" y="146" width="220" height="220" rx="50" fill="url(#artEmblem)"/>
    <g transform="translate(256, 256) scale(5.1) translate(${-GLYPH_CX}, ${-GLYPH_CY})" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z"/>
      <path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z"/>
    </g>
  </g>
</svg>`;

/** macOS 26 Icon Composer (.icon) layers (1024x1024) */
const macIconBgSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  ${auroraDefs()}
  <rect width="1024" height="1024" fill="url(#g)"/>
</svg>`;

const macIconSparklesSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <g transform="translate(512, 512) scale(24.5) translate(${-GLYPH_CX}, ${-GLYPH_CY})" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z"/>
    <path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z"/>
  </g>
</svg>`;

const macIconJson = {
  fill: {
    "linear-gradient": [
      "srgb:0.48627,0.22745,0.92941,1.00000",
      "srgb:0.02353,0.71373,0.83137,1.00000",
    ],
    orientation: {
      start: { x: 0.0, y: 0.0 },
      stop: { x: 1.0, y: 1.0 },
    },
  },
  "fill-specializations": [
    {
      appearance: "dark",
      value: {
        "linear-gradient": [
          "srgb:0.13333,0.09412,0.24314,1.00000",
          "srgb:0.06275,0.07059,0.13333,1.00000",
        ],
        orientation: {
          start: { x: 0.0, y: 0.0 },
          stop: { x: 1.0, y: 1.0 },
        },
      },
    },
  ],
  groups: [
    {
      layers: [
        {
          glass: true,
          "image-name": "sparkles.svg",
          name: "sparkles",
          position: {
            scale: 1.0,
            "translation-in-points": [0, 0],
          },
        },
      ],
      shadow: {
        kind: "neutral",
        opacity: 0.35,
      },
      translucency: {
        enabled: true,
        value: 0.15,
      },
    },
    {
      layers: [
        {
          glass: false,
          hidden: false,
          "image-name": "bg.svg",
          name: "aurora-bg",
          position: {
            scale: 1.0,
            "translation-in-points": [0, 0],
          },
        },
      ],
      "hidden-specializations": [
        {
          appearance: "dark",
          value: true,
        },
      ],
    },
  ],
  "supported-platforms": {
    circles: ["watchOS"],
    squares: "shared",
  },
};

async function renderPngBuffer(svg, size, { opaque = false, background = "#0B0A14" } = {}) {
  const density = Math.min(2048, Math.max(512, size * 4));
  let pipe = sharp(Buffer.from(svg), { density }).resize(size, size);
  if (opaque) {
    pipe = pipe.flatten({ background }).removeAlpha();
  }
  return pipe.png({ compressionLevel: 9 }).toBuffer();
}

async function render(svg, size, out, opts = {}) {
  mkdirSync(dirname(out), { recursive: true });
  const buf = await renderPngBuffer(svg, size, opts);
  writeFileSync(out, buf);
  console.log(out);
}

/** Pack multiple PNG buffers into a standard multi-DPI Windows/Web .ico file. */
function packIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  for (let i = 0; i < count; i++) {
    const { size, buf } = entries[i];
    const off = i * 16;
    dir[off] = size >= 256 ? 0 : size;
    dir[off + 1] = size >= 256 ? 0 : size;
    dir[off + 2] = 0; // palette
    dir[off + 3] = 0; // reserved
    dir.writeUInt16LE(1, off + 4); // planes
    dir.writeUInt16LE(32, off + 6); // bpp
    dir.writeUInt32LE(buf.length, off + 8);
    dir.writeUInt32LE(offset, off + 12);
    offset += buf.length;
  }
  return Buffer.concat([header, dir, ...entries.map((e) => e.buf)]);
}

const desktop = join(root, "apps/desktop");
const mobileExpo = join(root, "apps/mobile/assets");
const webPublic = join(root, "apps/web/public");
const webApp = join(root, "apps/web/src/app");

// 1. Desktop app icons
// 1a. macOS 26 Tahoe native Icon Composer .icon bundle (compiled by electron-builder via actool into Assets.car + Icon.icns)
const macIconDir = join(desktop, "build/AppIcon.icon");
mkdirSync(join(macIconDir, "Assets"), { recursive: true });
writeFileSync(join(macIconDir, "icon.json"), JSON.stringify(macIconJson, null, 2) + "\n", "utf8");
writeFileSync(join(macIconDir, "Assets/bg.svg"), macIconBgSvg, "utf8");
writeFileSync(join(macIconDir, "Assets/sparkles.svg"), macIconSparklesSvg, "utf8");
console.log(macIconDir);

// 1b. Linux / fallback desktop icon (1024x1024 squircle with balanced 6.25% margin)
await render(rounded(4), 1024, join(desktop, "build/icon.png"));

// 1c. Windows & Web multi-DPI .ico (16, 24, 32, 48, 64, 128, 256)
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const icoEntries = [];
for (const sz of icoSizes) {
  const strokeW = sz <= 24 ? 2.4 : 2;
  const buf = await renderPngBuffer(rounded(2, strokeW), sz);
  icoEntries.push({ size: sz, buf });
}
const icoBuffer = packIco(icoEntries);
for (const out of [
  join(desktop, "build/icon.ico"),
  join(desktop, "static/icon.ico"),
  join(webApp, "favicon.ico"),
]) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, icoBuffer);
  console.log(out);
}

// 1d. Desktop runtime static icons (Windows/Linux window, notification & tray)
await render(rounded(2), 256, join(desktop, "static/icon.png"));
await render(rounded(2), 512, join(desktop, "static/icon@2x.png"));
await render(rounded(2), 32, join(desktop, "static/tray.png"));
await render(rounded(2), 64, join(desktop, "static/tray@2x.png"));

// 1e. macOS native menu bar template icon (18x18 pt @1x and 36x36 @2x)
await render(trayTemplateSvg, 18, join(desktop, "static/trayTemplate.png"));
await render(trayTemplateSvg, 36, join(desktop, "static/trayTemplate@2x.png"));

// 2. Mobile Expo assets (iOS Light/Dark/Tinted + Splash + Android Adaptive & Notification)
await render(square(1.42), 1024, join(mobileExpo, "icon.png"), { opaque: true });
await render(iosDark, 1024, join(mobileExpo, "icon-dark.png"));
await render(iosTinted, 1024, join(mobileExpo, "icon-tinted.png"), { opaque: true, background: "#121216" });
await render(rounded(2), 1024, join(mobileExpo, "splash-icon.png"));
await render(androidBg, 1024, join(mobileExpo, "android-icon-background.png"), { opaque: true });
await render(androidFg, 1024, join(mobileExpo, "android-icon-foreground.png"));
await render(androidMono, 1024, join(mobileExpo, "android-icon-monochrome.png"));
await render(notificationBadgeSvg, 96, join(mobileExpo, "notification-icon.png"));
await render(rounded(2), 48, join(mobileExpo, "favicon.png"));

// 3. Web favicons, apple-touch-icon, PWA icons, notification badge & MediaSession artwork
const faviconSvgContent = rounded(2);
writeFileSync(join(webPublic, "favicon.svg"), faviconSvgContent, "utf8");
writeFileSync(join(webPublic, "favicon-aurora.svg"), faviconSvgContent, "utf8");
console.log(join(webPublic, "favicon.svg"));
console.log(join(webPublic, "favicon-aurora.svg"));

// Remove legacy obsolete theme favicons if still present
for (const legacy of ["favicon-arc.svg", "favicon-baseline.svg"]) {
  rmSync(join(webPublic, legacy), { force: true });
}

await render(rounded(2), 512, join(webPublic, "favicon.png"));
await render(square(1.38), 180, join(webPublic, "apple-touch-icon.png"), { opaque: true });
await render(rounded(2), 192, join(webPublic, "pwa-icon-192.png"));
await render(rounded(2), 512, join(webPublic, "pwa-icon-512.png"));
await render(square(1.36), 192, join(webPublic, "pwa-maskable-192.png"), { opaque: true });
await render(square(1.36), 512, join(webPublic, "pwa-maskable-512.png"), { opaque: true });
await render(notificationBadgeSvg, 96, join(webPublic, "notification-badge.png"));
await render(mediaArtworkSvg, 512, join(webPublic, "memento-artwork-512.png"), { opaque: true, background: "#0B0A14" });
await render(mediaArtworkSvg, 192, join(webPublic, "memento-artwork-192.png"), { opaque: true, background: "#0B0A14" });

console.log("All brand icons generated successfully!");
