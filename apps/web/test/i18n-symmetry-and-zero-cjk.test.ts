import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import zhCN from "../src/lib/i18n/zh-CN";
import enUS from "../src/lib/i18n/en-US";

function collectLeaves(obj: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") {
        out.set(next, v);
      } else {
        for (const [ck, cv] of collectLeaves(v, next)) {
          out.set(ck, cv);
        }
      }
    }
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

describe("i18n bilingual symmetry & zero-hardcoded-CJK guard", () => {
  it("keeps zh-CN and en-US keys 100% symmetric with matching non-empty values and placeholders", () => {
    const zh = collectLeaves(zhCN);
    const en = collectLeaves(enUS);

    const missingInEn = [...zh.keys()].filter((k) => !en.has(k));
    const missingInZh = [...en.keys()].filter((k) => !zh.has(k));
    expect(missingInEn, `Missing in en-US: ${missingInEn.join(", ")}`).toEqual([]);
    expect(missingInZh, `Missing in zh-CN: ${missingInZh.join(", ")}`).toEqual([]);

    const asymmetricEmpty: string[] = [];
    const placeholderMismatches: string[] = [];
    for (const [key, zhVal] of zh.entries()) {
      const enVal = en.get(key)!;
      const zhEmpty = !zhVal.trim();
      const enEmpty = !enVal.trim();
      if (zhEmpty !== enEmpty) {
        asymmetricEmpty.push(`${key}: zh=${zhEmpty ? "empty" : "set"} vs en=${enEmpty ? "empty" : "set"}`);
      }
      const zhPh = placeholdersOf(zhVal);
      const enPh = placeholdersOf(enVal);
      if (zhPh.join(",") !== enPh.join(",")) {
        placeholderMismatches.push(`${key}: zh=[${zhPh.join(",")}] vs en=[${enPh.join(",")}]`);
      }
    }
    expect(asymmetricEmpty, asymmetricEmpty.join("\n")).toEqual([]);
    expect(placeholderMismatches, placeholderMismatches.join("\n")).toEqual([]);
  });

  it("contains zero hardcoded user-facing CJK strings in Studio and VideoPlayer modules", () => {
    const srcRoot = join(__dirname, "../src");
    const files = [
      "app/studio/page.tsx",
      "components/viewers/VideoPlayer.tsx",
      "components/viewers/VideoTranscriptPanel.tsx",
      "components/viewers/VideoMobileMoreMenu.tsx",
    ];
    const hits: string[] = [];
    for (const rel of files) {
      const lines = readFileSync(join(srcRoot, rel), "utf8").split("\n");
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (
          trimmed.startsWith("//") ||
          trimmed.startsWith("*") ||
          trimmed.startsWith("/*") ||
          trimmed.startsWith("{/*")
        ) {
          return;
        }
        const withoutInlineComment = line.replace(/(^|[^:])\/\/.*$/, "$1");
        if (/[\u4e00-\u9fff]/.test(withoutInlineComment)) {
          hits.push(`${rel}:${idx + 1}: ${withoutInlineComment.trim().slice(0, 120)}`);
        }
      });
    }
    expect(hits, hits.join("\n")).toEqual([]);
  });
});
