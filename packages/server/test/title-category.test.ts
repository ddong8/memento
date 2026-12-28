import { describe, expect, it } from "vitest";

import { safeDecodePbtxtString } from "../src/services/ingest/title-category";

describe("safeDecodePbtxtString single-pass unescaping (no double-unescaping)", () => {
  it("preserves escaped backslashes before n/r/t/quote/octal without double-unescaping", () => {
    // Windows path with escaped backslash followed by 'n'
    expect(safeDecodePbtxtString("C:\\\\new_folder")).toBe("C:\\new_folder");
    // Escaped backslash followed by 't'
    expect(safeDecodePbtxtString("a\\\\tb")).toBe("a\\tb");
    // Escaped backslash followed by 'r'
    expect(safeDecodePbtxtString("a\\\\rb")).toBe("a\\rb");
    // Escaped backslash followed by 'n' in text
    expect(safeDecodePbtxtString("hello\\\\nworld")).toBe("hello\\nworld");
    // Escaped backslash followed by octal digits must not decode octal
    expect(safeDecodePbtxtString("C:\\\\012_dir")).toBe("C:\\012_dir");
    // Escaped backslash followed by escaped quote
    expect(safeDecodePbtxtString('\\\\\\"')).toBe('\\"');
    // Consecutive escaped backslashes
    expect(safeDecodePbtxtString("\\\\\\\\")).toBe("\\\\");
  });

  it("decodes literal escape sequences (\\n, \\r, \\t, \\\") exactly once", () => {
    expect(safeDecodePbtxtString("hello\\nworld")).toBe("hello world");
    expect(safeDecodePbtxtString("a\\tb")).toBe("a b");
    expect(safeDecodePbtxtString("line1\\r\\nline2")).toBe("line1 line2");
    expect(safeDecodePbtxtString('say \\"hi\\"')).toBe('say "hi"');
    expect(safeDecodePbtxtString("")).toBe("");
  });

  it("decodes octal UTF-8 byte sequences alongside standard escapes without cross-pass double-unescaping", () => {
    expect(
      safeDecodePbtxtString(
        "\\343\\200\\220\\345\\211\\215\\346\\226\\207\\345\\257\\271\\350\\257\\235\\345\\216\\206\\345\\217\\262\\343\\200\\221\\n\\347\\224\\250\\346\\210\\267: \\350\\277\\231\\344\\270\\252\\351\\241\\271\\347\\233\\256",
      ),
    ).toBe("【前文对话历史】 用户: 这个项目");
    // Octal 0134 is ASCII '\\'; followed by 'n' it must remain literal "\n", not become a space
    expect(safeDecodePbtxtString("\\134n")).toBe("\\n");
    // Mixed octal Chinese + escaped Windows path + quotes
    expect(safeDecodePbtxtString('\\346\\265\\213\\350\\257\\225 \\"C:\\\\new_folder\\\\test\\"')).toBe('测试 "C:\\new_folder\\test"');
  });
});
