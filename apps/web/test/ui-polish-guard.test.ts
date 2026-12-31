// Guards the UI polish & design-system invariants:
// 1. Visible text doesn't use emoji as icons (line vector icons only).
// 2. Top bar has no language/skin switcher (belongs in avatar menu).
// 3. globals.css binds Tailwind v4 dark: to [data-theme="dark"] and defines --breakpoint-xs.
// 4. Zero undefined var(--aurora-*) ghost CSS variables.
// 5. Zero invalid non-0.25-step Tailwind decimal spacing classes and dead @tailwindcss/typography classes.
// 6. Zero native window.confirm / alert / prompt calls in UI code (use ConfirmDialog).
// 7. Zero decorative CSS gradients (allowlist covers only functional readability scrims, fold masks & progress fills).
// 8. Single vector icon system (zero react-icons/fi imports; use internal <Icon>).
// 9. Zero native <select> elements (use CustomSelect for consistent desktop/mobile styling).
// 10. Zero redundant native DOM title= hover tooltips (use aria-label for icon buttons; iframe title allowed for a11y).
// 11. Zero dark-mode low-contrast solid semantic/accent backgrounds paired with white foreground text (WCAG AA >= 4.5:1).
// 12. Strict repo-wide mathematical HSL purple-hue & neon-pink (#EC4899) guard across all .ts/.tsx/.css files in apps/web/src (minimal brand-only allowlist).
// 13. Mathematical WCAG 2.1 AA (>= 4.5:1) + APCA perceptual contrast (|Lc| >= 60 / >= 55 danger / >= 70 white on primary) guard across all 6 skins×themes on bg, bg-grouped & surface-solid, plus Display P3 oklch() & prefers-contrast: more checks.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "../src");
const EMOJI = /(["`>]|^\s+)([\u{1F300}-\u{1FAFF}☀-➿⭐✅❌]️?)\s?(?=[\w一-鿿（(「#$[{])/u;
// An emoji alone as an element's content (<span>🎨</span>), or as a ternary's quoted result ("🔊" : "🔇")
const EMOJI_ALONE = /(>\s*[\u{1F300}-\u{1FAFF}☀-➿⭐✅❌]️?\s*<)|(\?\s*"[\u{1F300}-\u{1FAFF}☀-➿⭐]️?"\s*:)/u;
// Lines that match or strip markers in agent output, not text shown as a label
const SKIP = /\\s|\\\[|RegExp|\.test\(|\.match\(|\.replace\(|startsWith|includes\(/;
// Only MarkdownViewer renders agent markdown content where emoji can appear in parser matchers
const ALLOW_EMOJI = new Set(["components/viewers/MarkdownViewer.tsx"]);

// Functional-only gradient allowlist: text fold masks, media control dark scrims, audio seekbar fill
const ALLOW_GRADIENT_FILES = new Set([
  "app/projects/[id]/page.tsx",
  "components/projects/BusinessBlueprintCard.tsx",
  "components/viewers/AudioPlayer.tsx",
  "components/viewers/MarkdownDocViewer.tsx",
  "components/viewers/VideoPlayer.tsx",
]);

function files(dir: string, exts = /\.(tsx|ts)$/): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p, exts) : exts.test(n) ? [p] : [];
  });
}

describe("UI polish guard", () => {
  it("visible text doesn't use emoji as icons", () => {
    const hits: string[] = [];
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      if (ALLOW_EMOJI.has(rel) || rel.startsWith("lib/i18n/en-US")) continue;
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("{/*") || SKIP.test(line)) return;
        if (EMOJI.test(line) || EMOJI_ALONE.test(line)) hits.push(`${rel}:${i + 1}: ${t.slice(0, 90)}`);
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("the top bar has no language or skin switcher", () => {
    const header = readFileSync(join(SRC, "components/layout/Header.tsx"), "utf8");
    expect(header).not.toMatch(/SkinPicker|setLocale/);
  });

  it("globals.css binds Tailwind dark variant to [data-theme=dark] and defines xs breakpoint", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");
    expect(css).toContain("@custom-variant dark");
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain("--breakpoint-xs:");
    expect(css).toMatch(/overflow-x:\s*(?:hidden|clip)/);
  });

  it("references no undefined --aurora-* CSS variables", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");
    const definedVars = new Set([...css.matchAll(/(--aurora-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    const hits: string[] = [];
    for (const f of files(SRC, /\.(tsx|ts|css)$/)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        for (const m of line.matchAll(/var\((--aurora-[a-z0-9-]+)/g)) {
          if (!definedVars.has(m[1])) hits.push(`${rel}:${i + 1}: ${m[1]}`);
        }
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("uses no dead Tailwind v4 decimal spacing or uninstalled typography plugin classes", () => {
    const hits: string[] = [];
    const badSpace = /(?:^|[\s"'`])(?:p[xytrbl]?|m[xytrbl]?|gap)-(?:0\.[12346789]|1\.[12346789])(?=[\s"'`]|$)/;
    const deadProse = /\bprose-(?:sm|slate|gray|zinc|neutral|invert)\b/;
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*")) return;
        if (badSpace.test(line)) hits.push(`spacing ${rel}:${i + 1}: ${t.slice(0, 80)}`);
        if (deadProse.test(line)) hits.push(`prose ${rel}:${i + 1}: ${t.slice(0, 80)}`);
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("avoids native browser window.confirm / window.alert / window.prompt dialogs", () => {
    const hits: string[] = [];
    const callRe = /(?:^|[^.\w"'`])(?:window\.)?(?:confirm|alert|prompt)\s*\(/;
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      if (rel.startsWith("lib/i18n/") || rel === "components/ui/ConfirmDialog.tsx") continue;
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (callRe.test(line)) hits.push(`${rel}:${i + 1}: ${t.slice(0, 90)}`);
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("avoids decorative CSS gradients outside functional readability scrims", () => {
    const hits: string[] = [];
    const gradRe = /(?:bg-gradient-to-|linear-gradient\(|radial-gradient\(|conic-gradient\()/;
    const maskLineRe = /(?:-webkit-)?mask-image\s*:/;
    for (const f of files(SRC, /\.(tsx|ts|css)$/)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      if (ALLOW_GRADIENT_FILES.has(rel)) continue;
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (maskLineRe.test(t)) return;
        if (gradRe.test(line)) hits.push(`${rel}:${i + 1}: ${t.slice(0, 90)}`);
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("uses the single internal Icon system instead of react-icons/fi", () => {
    const hits: string[] = [];
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (/["']react-icons(?:\/[^"']*)?["']/.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("uses CustomSelect instead of native <select> elements", () => {
    const hits: string[] = [];
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (/<select[\s>]/.test(line)) hits.push(`${rel}:${i + 1}: ${t.slice(0, 90)}`);
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("avoids redundant native DOM title= hover tooltips on UI elements", () => {
    const hits: string[] = [];
    const allowFiles = new Set(["lib/rehype-katex-local.ts"]);
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      if (allowFiles.has(rel)) continue;
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (!/(?<![A-Za-z0-9_-])title=/.test(line)) return;
        // Identify the opening JSX tag this attribute belongs to
        const ctx = lines.slice(Math.max(0, i - 14), i + 1).join("\n");
        const matches = [...ctx.matchAll(/<([A-Za-z][A-Za-z0-9._-]*)\b/g)];
        const tag = matches.length ? matches[matches.length - 1][1] : "";
        if ((/^[a-z]/.test(tag) && tag !== "iframe") || tag === "Btn") {
          hits.push(`${rel}:${i + 1} <${tag}>: ${t.slice(0, 90)}`);
        }
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("keeps globals.css prose inside @layer components and uses overflow-x: clip", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");
    expect(css).toContain("@layer components");
    expect(css).toMatch(/overflow-x:\s*clip/);
    expect(css).not.toMatch(/html,\s*\n?body\s*\{[^}]*overflow-x:\s*hidden/);
  });

  it("keeps official Memento App Icon gradient in MementoMark and avoids Canvas linear gradients in 3D viewers", () => {
    const mark = readFileSync(join(SRC, "components/aurora/MementoMark.tsx"), "utf8");
    expect(mark).toContain("<linearGradient");
    expect(mark).toContain("#7C3AED");
    expect(mark).toContain("#EC4899");
    expect(mark).toContain("#06B6D4");
    const galaxy = readFileSync(join(SRC, "components/memory/MemoryGalaxy3D.tsx"), "utf8");
    const matrix = readFileSync(join(SRC, "components/skills/SkillMatrix3D.tsx"), "utf8");
    expect(galaxy).not.toContain("createLinearGradient");
    expect(matrix).not.toContain("createLinearGradient");
  });

  it("uses @media(hover:hover) instead of sm:opacity-0 sm:group-hover:opacity-100 so touch tablets stay usable", () => {
    const hits: string[] = [];
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (/\bsm:opacity-0\b[^\n"]*\bsm:group-hover:opacity-100\b/.test(line)) {
          hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 90)}`);
        }
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("never pairs solid --aurora-{accent,warn,danger,success,info} backgrounds with white text (prevents dark-mode WCAG AA contrast failure)", () => {
    const hits: string[] = [];
    const solidBgRe =
      /bg-\[var\(--aurora-(?:accent|warn|danger|success|info)\)\](?!\/)|background(?:Color|-color)?:\s*["']?var\(--aurora-(?:accent|warn|danger|success|info)\)/;
    const whiteFgRe = /\btext-white\b|color:\s*["']?(?:#fff(?:fff)?|white)\b/i;
    for (const f of files(SRC, /\.(tsx|ts|css)$/)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (!solidBgRe.test(line)) return;
        const ctx = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 4)).join(" ");
        if (whiteFgRe.test(ctx)) {
          hits.push(`${rel}:${i + 1}: ${t.slice(0, 95)}`);
        }
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("enforces strict repo-wide mathematical HSL purple-hue guard across all .ts/.tsx/.css files", () => {
    const BRAND_PURPLE_ALLOW_FILES = new Set([
      "components/aurora/BrandMark.tsx",
      "components/aurora/Icon.tsx",
      "lib/ask/agent-modes.ts",
      "lib/ask/conversation-agent.ts",
    ]);
    const BRAND_PURPLE_KEYWORD_RE = /\b(?:obsidian|kiro|copilot)\b/i;

    const hexRe = /(?<![0-9a-fA-F])#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?(?![0-9a-fA-F])/g;
    const hexNumRe = /\b0x([0-9a-fA-F]{6})\b/g;
    const rgbRe = /\brgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})(?:\s*[,/]\s*[\d.]+%?)?\s*\)/gi;
    const twPurpleRe =
      /\b(?:bg|text|border|ring|from|via|to|fill|stroke|shadow|accent|decoration|outline)-(?:purple|violet|indigo|fuchsia)-\d{2,3}\b/g;
    const neonPinkRe = /(?<![0-9a-fA-F])#ec4899\b|\b0xec4899\b|\brgba?\(\s*236\s*[,\s]\s*72\s*[,\s]\s*153\b/gi;

    const rgbToHsl = (r: number, g: number, b: number): [number, number, number] => {
      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      const max = Math.max(rn, gn, bn);
      const min = Math.min(rn, gn, bn);
      const d = max - min;
      const l = (max + min) / 2;
      let h = 0;
      let s = 0;
      if (d !== 0) {
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
        else if (max === gn) h = ((bn - rn) / d + 2) * 60;
        else h = ((rn - gn) / d + 4) * 60;
      }
      return [h, s * 100, l * 100];
    };

    const checkRgb = (r: number, g: number, b: number): string | null => {
      if (r > 255 || g > 255 || b > 255) return null;
      const [h, s, l] = rgbToHsl(r, g, b);
      if (h >= 232 && h <= 312 && s >= 15 && l >= 8 && l <= 96) {
        return `H=${h.toFixed(1)}° S=${s.toFixed(1)}% L=${l.toFixed(1)}%`;
      }
      return null;
    };

    const hits: string[] = [];
    for (const f of files(SRC, /\.(tsx|ts|css)$/)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      // Allowlist (a): official Memento App Icon 3-stop gradient
      if (rel === "components/aurora/MementoMark.tsx") continue;

      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("{/*")) return;
        // Allowlist (b): third-party official brand color lines (obsidian / kiro / copilot) in brand registry files only
        if (BRAND_PURPLE_ALLOW_FILES.has(rel) && BRAND_PURPLE_KEYWORD_RE.test(line)) return;

        for (const m of line.matchAll(twPurpleRe)) {
          hits.push(`${rel}:${i + 1} [tw:${m[0]}]: ${t.slice(0, 95)}`);
        }

        for (const m of line.matchAll(neonPinkRe)) {
          hits.push(`${rel}:${i + 1} [neon-pink:${m[0]}]: ${t.slice(0, 95)}`);
        }

        for (const m of line.matchAll(hexRe)) {
          const hex = m[1]!;
          const bad = checkRgb(
            parseInt(hex.slice(0, 2), 16),
            parseInt(hex.slice(2, 4), 16),
            parseInt(hex.slice(4, 6), 16),
          );
          if (bad) hits.push(`${rel}:${i + 1} [${m[0]} ${bad}]: ${t.slice(0, 95)}`);
        }

        for (const m of line.matchAll(hexNumRe)) {
          const hex = m[1]!;
          const bad = checkRgb(
            parseInt(hex.slice(0, 2), 16),
            parseInt(hex.slice(2, 4), 16),
            parseInt(hex.slice(4, 6), 16),
          );
          if (bad) hits.push(`${rel}:${i + 1} [${m[0]} ${bad}]: ${t.slice(0, 95)}`);
        }

        for (const m of line.matchAll(rgbRe)) {
          const bad = checkRgb(Number(m[1]), Number(m[2]), Number(m[3]));
          if (bad) hits.push(`${rel}:${i + 1} [${m[0]} ${bad}]: ${t.slice(0, 95)}`);
        }
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("enforces WCAG 2.1 AA >= 4.5:1 and APCA perceptual contrast across all 6 skins×themes on bg/bg-grouped/surface plus Display P3 oklch() and prefers-contrast: more", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");

    expect(css).toContain("@media (color-gamut: p3)");
    expect(css).toMatch(/@media\s*\(color-gamut:\s*p3\)[\s\S]*oklch\(/);
    expect(css).toContain("@media (prefers-contrast: more)");

    const extractBlock = (selector: string): string => {
      const idx = css.indexOf(selector);
      expect(idx, `missing CSS block for ${selector}`).toBeGreaterThanOrEqual(0);
      const open = css.indexOf("{", idx);
      expect(open, `missing opening brace for ${selector}`).toBeGreaterThan(idx);
      let depth = 0;
      for (let i = open; i < css.length; i++) {
        if (css[i] === "{") depth++;
        else if (css[i] === "}") {
          depth--;
          if (depth === 0) return css.slice(open + 1, i);
        }
      }
      throw new Error(`unclosed CSS block for ${selector}`);
    };

    const parseHexVars = (block: string): Map<string, string> => {
      const cleaned = block.replace(/\/\*[\s\S]*?\*\//g, "");
      const map = new Map<string, string>();
      for (const m of cleaned.matchAll(/(--aurora-[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\b/g)) {
        const raw = m[2]!.trim().replace(/^#/, "");
        const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
        map.set(m[1]!, `#${full.toUpperCase()}`);
      }
      return map;
    };

    const hexToRgb = (hex: string): [number, number, number] => {
      const clean = hex.trim().replace(/^#/, "");
      const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
      return [
        parseInt(full.slice(0, 2), 16),
        parseInt(full.slice(2, 4), 16),
        parseInt(full.slice(4, 6), 16),
      ];
    };

    const relativeLuminance = (hex: string): number => {
      const [r, g, b] = hexToRgb(hex).map((v) => {
        const channel = v / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };

    const contrastRatio = (hexA: string, hexB: string): number => {
      const la = relativeLuminance(hexA);
      const lb = relativeLuminance(hexB);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };

    // APCA-W3 0.0.98G-4g perceptual lightness contrast (Lc)
    const sRGBtoY = (hex: string): number => {
      const [r, g, b] = hexToRgb(hex);
      return (
        0.2126729 * (r / 255) ** 2.4 +
        0.7151522 * (g / 255) ** 2.4 +
        0.0721750 * (b / 255) ** 2.4
      );
    };

    const apcaLc = (txtHex: string, bgHex: string): number => {
      let yTxt = sRGBtoY(txtHex);
      let yBg = sRGBtoY(bgHex);
      const blkThrs = 0.022;
      const blkClmp = 1.414;
      if (yTxt < blkThrs) yTxt += (blkThrs - yTxt) ** blkClmp;
      if (yBg < blkThrs) yBg += (blkThrs - yBg) ** blkClmp;
      if (Math.abs(yBg - yTxt) < 0.0005) return 0;
      if (yBg > yTxt) {
        const sapc = (yBg ** 0.56 - yTxt ** 0.57) * 1.14;
        return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
      }
      const sapc = (yBg ** 0.65 - yTxt ** 0.62) * 1.14;
      return sapc > -0.1 ? 0 : (sapc + 0.027) * 100;
    };

    const baseSemantic: Record<"light" | "dark", Map<string, string>> = {
      light: parseHexVars(extractBlock(":root {")),
      dark: parseHexVars(extractBlock(':root[data-theme="dark"] {')),
    };

    const skinSpecs = [
      { skin: "aurora", theme: "light", selector: ':root,\n:root[data-skin="aurora"][data-theme="light"]' },
      { skin: "aurora", theme: "dark", selector: ':root[data-skin="aurora"][data-theme="dark"]' },
      { skin: "arc", theme: "light", selector: ':root[data-skin="arc"][data-theme="light"]' },
      { skin: "arc", theme: "dark", selector: ':root[data-skin="arc"][data-theme="dark"]' },
      { skin: "baseline", theme: "light", selector: ':root[data-skin="baseline"][data-theme="light"]' },
      { skin: "baseline", theme: "dark", selector: ':root[data-skin="baseline"][data-theme="dark"]' },
    ] as const;

    const fgTokens = [
      "--aurora-fg1",
      "--aurora-fg2",
      "--aurora-fg3",
      "--aurora-fg4",
      "--aurora-accent",
      "--aurora-success",
      "--aurora-warn",
      "--aurora-danger",
      "--aurora-info",
    ] as const;

    const resolved = new Map<string, Map<string, string>>();
    const contrastFailures: string[] = [];

    for (const spec of skinSpecs) {
      const merged = new Map<string, string>([
        ...baseSemantic[spec.theme],
        ...parseHexVars(extractBlock(spec.selector)),
      ]);
      const key = `${spec.skin}:${spec.theme}`;
      resolved.set(key, merged);

      const bg = merged.get("--aurora-bg");
      const bgGrouped = merged.get("--aurora-bg-grouped");
      const surface = merged.get("--aurora-surface-solid");
      const primary = merged.get("--aurora-primary-grad");
      expect(bg, `${key} missing --aurora-bg`).toBeDefined();
      expect(bgGrouped, `${key} missing --aurora-bg-grouped`).toBeDefined();
      expect(surface, `${key} missing --aurora-surface-solid`).toBeDefined();
      expect(primary, `${key} missing --aurora-primary-grad`).toBeDefined();

      const canvases = [
        ["--aurora-bg", bg!],
        ["--aurora-bg-grouped", bgGrouped!],
        ["--aurora-surface-solid", surface!],
      ] as const;

      for (const token of fgTokens) {
        const val = merged.get(token);
        expect(val, `${key} missing ${token}`).toBeDefined();
        const minLc = token === "--aurora-danger" ? 55 : 60;
        for (const [canvasName, canvasHex] of canvases) {
          const cr = contrastRatio(val!, canvasHex);
          if (cr < 4.5) {
            contrastFailures.push(`${key} ${token}(${val}) vs ${canvasName}(${canvasHex}) = ${cr.toFixed(2)}:1 < 4.5:1`);
          }
          const lc = Math.abs(apcaLc(val!, canvasHex));
          if (lc < minLc) {
            contrastFailures.push(`${key} ${token}(${val}) vs ${canvasName}(${canvasHex}) = APCA |Lc| ${lc.toFixed(1)} < ${minLc}`);
          }
        }
      }

      const whiteOnPrimary = contrastRatio("#FFFFFF", primary!);
      if (whiteOnPrimary < 4.5) {
        contrastFailures.push(`${key} #FFFFFF vs --aurora-primary-grad(${primary}) = ${whiteOnPrimary.toFixed(2)}:1 < 4.5:1`);
      }
      const whiteOnPrimaryLc = Math.abs(apcaLc("#FFFFFF", primary!));
      if (whiteOnPrimaryLc < 70) {
        contrastFailures.push(`${key} #FFFFFF vs --aurora-primary-grad(${primary}) = APCA |Lc| ${whiteOnPrimaryLc.toFixed(1)} < 70`);
      }
    }

    expect(contrastFailures, contrastFailures.join("\n")).toEqual([]);

    // 3 skins must have mutually distinct --aurora-accent in both Light and Dark modes
    const lightAccents = ["aurora", "arc", "baseline"].map((s) => resolved.get(`${s}:light`)!.get("--aurora-accent")!);
    const darkAccents = ["aurora", "arc", "baseline"].map((s) => resolved.get(`${s}:dark`)!.get("--aurora-accent")!);
    expect(new Set(lightAccents).size, `Light accents must be 3 distinct colors: ${lightAccents.join(", ")}`).toBe(3);
    expect(new Set(darkAccents).size, `Dark accents must be 3 distinct colors: ${darkAccents.join(", ")}`).toBe(3);

    // Default Aurora skin --aurora-accent must stay distinct from semantic --aurora-info in both Light and Dark modes
    for (const theme of ["light", "dark"] as const) {
      const vars = resolved.get(`aurora:${theme}`)!;
      expect(
        vars.get("--aurora-accent"),
        `aurora:${theme} --aurora-accent must differ from --aurora-info`,
      ).not.toBe(vars.get("--aurora-info"));
    }
  });

  it("keeps .memento-touch-target inside @layer components and never overrides .absolute/.fixed/.sticky on coarse pointers", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");
    expect(css).not.toMatch(/^\s*\.memento-touch-target\s*\{\s*position:\s*relative;?\s*\}/m);
    expect(css).toMatch(
      /@layer\s+components\s*\{[\s\S]*?@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.memento-touch-target:not\(\.absolute\):not\(\.fixed\):not\(\.sticky\)\s*\{\s*position:\s*relative;/,
    );
  });

  it("renders Markdown <ol>/<ul> markers in-flow via CSS flex + counters so numbers never clip and <ul>/<ol> align cleanly", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");
    const mdComponents = readFileSync(join(SRC, "components/viewers/markdown/components.tsx"), "utf8");
    expect(css).toContain("ol.memento-md-ol > li.memento-md-li::before");
    expect(css).toContain("ul.memento-md-ul > li.memento-md-li::before");
    expect(css).toContain('content: counter(memento-ol) "."');
    expect(css).toContain("flex-shrink: 0;");
    expect(css).not.toContain(":is(.prose, .prose-ask-mobile) :is(ol, ul) { padding-left: 1.05rem; }");
    expect(mdComponents).toContain("memento-md-ol");
    expect(mdComponents).toContain("memento-md-ul");
    expect(mdComponents).toContain("memento-md-li");
    expect(mdComponents).not.toContain("list-decimal");
  });
});
