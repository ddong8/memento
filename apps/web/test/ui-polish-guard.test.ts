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
// 12. Zero hardcoded Tailwind purple/indigo/violet utility classes in general UI components (use semantic design tokens).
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
    for (const f of files(SRC, /\.(tsx|ts|css)$/)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      if (ALLOW_GRADIENT_FILES.has(rel)) continue;
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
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

  it("avoids hardcoded Tailwind purple/indigo/violet utility colors in general UI components", () => {
    const hits: string[] = [];
    const colorRe = /\b(?:bg|text)-(?:purple|indigo|violet)-[456]00\b/;
    const allowFileRe = /(?:MementoMark|Persona|Galaxy|SkillMatrix|Landing|theme)/;
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length + 1).replaceAll("\\", "/");
      if (allowFileRe.test(rel)) continue;
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (colorRe.test(line)) hits.push(`${rel}:${i + 1}: ${t.slice(0, 95)}`);
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });
});
