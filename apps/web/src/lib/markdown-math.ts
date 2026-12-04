/**
 * Linear-time LaTeX math preprocessor and code/math protection layer for MarkdownViewer.
 *
 * Goals:
 * 1. Normalize LaTeX delimiters (`\[...\]`, `\(...\)`, single-line `$$...$$`, fenced ```` ```math ````)
 *    into forms that `remark-math` + `rehype-katex` render in the right display/inline mode.
 * 2. Protect fenced code blocks, inline code spans, and math spans from prose-normalization regexes
 *    (such as stripping double asterisks or collapsing indentation).
 * 3. Avoid false positives on currency amounts (`$100` to `$200`, `$100-$200`), shell variables
 *    (`$HOME/$PATH`), and Markdown-escaped brackets/parens (`\[1\]`, `\(可选\)`).
 * 4. Prevent ugly red KaTeX parse errors on unclosed trailing `$$` blocks during live streaming.
 */

export interface ProtectedMarkdownResult {
  content: string;
  hasMath: boolean;
}

const FAST_MATH_OR_CODE_HINT_RE = /(?:\$|\\\(|\\\[|`|~~~)/;
const FAST_MATH_ONLY_HINT_RE = /(?:\$|\\\(|\\\[|```math\b|~~~math\b)/i;

const SINGLE_LETTER_TUPLE_RE = /^[A-Za-z](?:\s*,\s*[A-Za-z])+$/;
const FUNC_CALL_RE = /^[A-Za-z][A-Za-z0-9_']*\([^()\n]{1,60}\)$/;
const LATEX_CMD_RE = /\\(?:[A-Za-z]+|[{}|,;:! ])/;
const MATH_OP_RE = /[=^_{}<>+\-*/|≈≠≤≥±×÷∑∫√∞∈∉⊂⊃∪∩∀∃∂∇]/;
const BARE_IDENT_RE = /^[A-Za-z0-9_.:/-]+$/;
const ENV_VAR_INNER_RE = /^[A-Za-z_][A-Za-z0-9_/.:-]*$/;
const CURRENCY_PROSE_RE = /^\d[\d,.]*(?:[，。、；：！？;:!?]|\s+\S|,\s)/;

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAsciiIdentChar(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_"
  );
}

/** Pick a Private Use Area sentinel guaranteed not to collide with user input. */
function makeSentinel(input: string): { open: string; close: string } {
  let open = "\uE000";
  let close = "\uE001";
  while (input.includes(open) || input.includes(close)) {
    open += "\uE002";
    close += "\uE003";
  }
  return { open, close };
}

/** Check if a line's prefix before a block is only blockquote/list/indent markers. */
function parseLineBlockPrefix(beforeOnLine: string): {
  isBlockStart: boolean;
  contPrefix: string;
} {
  // Match optional leading spaces + optional blockquote markers + optional list bullet
  const m = beforeOnLine.match(/^([ \t]*(?:>[ \t]*)*)((?:[-*+]|\d+[.)])[ \t]+)?$/);
  if (!m) {
    // Line already has prose before the delimiter; derive blockquote prefix if any
    const bq = beforeOnLine.match(/^([ \t]*(?:>[ \t]*)*)/);
    return {
      isBlockStart: false,
      contPrefix: bq ? bq[1] : "",
    };
  }
  const quoteAndIndent = m[1] || "";
  const listMarker = m[2] || "";
  return {
    isBlockStart: true,
    contPrefix: quoteAndIndent + " ".repeat(listMarker.length),
  };
}

/** True when a single-line span appears inside a GFM Markdown table row. */
function isInsideTableRow(input: string, start: number, end: number): boolean {
  const lineStart = input.lastIndexOf("\n", start - 1) + 1;
  const nextNl = input.indexOf("\n", end);
  const lineEnd = nextNl === -1 ? input.length : nextNl;
  const before = input.slice(lineStart, start);
  const after = input.slice(end, lineEnd);
  const trimmedLine = input.slice(lineStart, lineEnd).trim();
  if (trimmedLine.startsWith("|")) return true;
  return before.includes("|") && after.includes("|");
}

/** Format a display math body as a multi-line `$$\n...\n$$` block that remark-math renders in displayMode. */
function formatDisplayMathBlock(
  input: string,
  start: number,
  end: number,
  rawInner: string,
): { formatted: string; consumeLeading: number } {
  const lineStart = input.lastIndexOf("\n", start - 1) + 1;
  const beforeOnLine = input.slice(lineStart, start);
  const { isBlockStart, contPrefix } = parseLineBlockPrefix(beforeOnLine);

  // Inside a blockquote (`> $$\n> ...\n> $$`), rawInner ends with the closing line's `> ` prefix.
  const cleanedInner = contPrefix.includes(">")
    ? rawInner.replace(/\n[ \t]*(?:>[ \t]*)+$/, "")
    : rawInner;
  const trimmed = cleanedInner.trim();
  if (!trimmed) {
    return { formatted: input.slice(start, end), consumeLeading: 0 };
  }

  // Keep single-line math inside GFM table cells on one line so it never breaks table syntax.
  if (!cleanedInner.includes("\n") && isInsideTableRow(input, start, end)) {
    return { formatted: `$$${trimmed}$$`, consumeLeading: 0 };
  }

  const nextNl = input.indexOf("\n", end);
  const afterOnLine = input.slice(end, nextNl === -1 ? input.length : nextNl);

  const bodyLines = trimmed.split("\n").map((line) => {
    if (!contPrefix) return line;
    // Don't double-prefix blockquote markers when the author already prefixed continuation lines
    if (contPrefix.trim() && line.trimStart().startsWith(">")) {
      return line;
    }
    if (line.startsWith(contPrefix)) return line;
    return contPrefix + line.trimStart();
  });

  // If the line before `$$`/`\[` is purely indentation (no blockquote or list marker), pull that
  // indentation into the protected block so normalizePlain's whitespace pass won't strip list indents.
  const canAbsorbIndent = isBlockStart && /^[ \t]+$/.test(beforeOnLine);
  const openPrefix = canAbsorbIndent ? beforeOnLine : "";
  const leadingBreak = isBlockStart ? "" : `\n${contPrefix}`;
  const trailingBreak = afterOnLine.trim().length > 0 ? `\n${contPrefix}` : "";

  const formatted = `${leadingBreak}${openPrefix}$$\n${bodyLines.join("\n")}\n${contPrefix}$$${trailingBreak}`;
  return { formatted, consumeLeading: canAbsorbIndent ? beforeOnLine.length : 0 };
}

/** Distinguish real LaTeX `\( ... \)` from Markdown-escaped parentheses like `\(可选\)` or `\(1\)`. */
function looksLikeLatexInlineParen(rawInner: string): boolean {
  const s = rawInner.trim();
  if (!s) return false;
  if (LATEX_CMD_RE.test(s)) return true;
  if (/^[A-Za-z]$/.test(s)) return true;
  if (SINGLE_LETTER_TUPLE_RE.test(s)) return true;
  if (FUNC_CALL_RE.test(s)) return true;
  // Bare hyphenated word or pure numbers/CJK without real math operators are escaped prose parens
  if (BARE_IDENT_RE.test(s) && !/[_^]/.test(s)) return false;
  if (MATH_OP_RE.test(s)) {
    // Reject dates like `2026-12-05` or plain hyphenated words like `foo-bar`
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) return false;
    return true;
  }
  return false;
}

/** Distinguish real LaTeX `\[ ... \]` from Markdown-escaped brackets like `\[1\]`, `\[TODO\]`, `\[可选\]`. */
function looksLikeLatexDisplayBracket(rawInner: string, charAfterClose: string): boolean {
  const s = rawInner.trim();
  if (!s) return false;
  // Escaped Markdown link `\[label\](url)`
  if (charAfterClose === "(") return false;
  // Multi-line `\[\n...\n\]` is almost always display math (unless it's a GitHub alert marker)
  if (rawInner.includes("\n") && !/^!?(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\b/i.test(s)) {
    return true;
  }
  if (LATEX_CMD_RE.test(s)) return true;
  if (FUNC_CALL_RE.test(s)) return true;
  // Reject bare citations/tags like `\[1\]`, `\[TODO\]`, `\[!NOTE\]`, `\[STATUS_STILL_RUNNING\]`, `\[可选\]`
  if (/^![A-Z]+$/i.test(s)) return false;
  if (BARE_IDENT_RE.test(s) && !/[=^]/.test(s)) return false;
  if (MATH_OP_RE.test(s)) {
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) return false;
    return true;
  }
  return false;
}

/** Validate a candidate `$ ... $` single-dollar inline math span against currency and shell-var false positives. */
function isValidSingleDollarMath(
  inner: string,
  charBeforeClose: string,
  charAfterClose: string,
): boolean {
  if (!inner) return false;
  // Closing `$` cannot follow whitespace (`$100 到 $200`)
  if (isWhitespace(charBeforeClose)) return false;
  // Closing `$` cannot precede a digit (`$100-$200`, `$50到$80`, `$100/$200`, `$5,$10`)
  if (charAfterClose && isDigit(charAfterClose)) return false;
  // Reject shell / env var pairs like `$HOME/$PATH`, `$HOME$PATH`, `$foo/$bar`
  if (charAfterClose && isAsciiIdentChar(charAfterClose)) {
    if (inner.length >= 2 && ENV_VAR_INNER_RE.test(inner)) return false;
    if (CURRENCY_PROSE_RE.test(inner) && !/[\\=+\-*/^_<>]/.test(inner)) return false;
  }
  // Reject currency-followed-by-prose like `售价$500，公式为$f(x)=0.8x$`
  if (CURRENCY_PROSE_RE.test(inner) && !/[\\=+\-*/^_<>]/.test(inner)) return false;
  return true;
}

/** Count consecutive backslashes immediately preceding `idx`. */
function countPrecedingBackslashes(input: string, idx: number): number {
  let count = 0;
  for (let k = idx - 1; k >= 0 && input[k] === "\\"; k--) {
    count++;
  }
  return count;
}

/** Match a fenced code block starting at line-start `i`. Returns end index and whether it is a closed `math` fence. */
function matchFencedCodeBlock(
  input: string,
  i: number,
  isStreaming: boolean,
): { end: number; isMathFence: boolean } | null {
  const lineStart = input.lastIndexOf("\n", i - 1) + 1;
  const before = input.slice(lineStart, i);
  // CommonMark fence can be preceded by optional blockquote markers and up to 3 spaces
  if (!/^(?:[ \t]*>[ \t]*)*[ \t]{0,3}$/.test(before)) return null;

  const ch = input[i];
  if (ch !== "`" && ch !== "~") return null;

  let fenceLen = 0;
  while (i + fenceLen < input.length && input[i + fenceLen] === ch) {
    fenceLen++;
  }
  if (fenceLen < 3) return null;

  const firstNl = input.indexOf("\n", i + fenceLen);
  const info = (firstNl === -1 ? input.slice(i + fenceLen) : input.slice(i + fenceLen, firstNl)).trim();
  // CommonMark: backtick fence info string cannot contain backticks
  if (ch === "`" && info.includes("`")) return null;

  const lang = (info.split(/\s+/)[0] || "").toLowerCase();
  if (firstNl === -1) {
    return { end: input.length, isMathFence: false };
  }

  let pos = firstNl + 1;
  let closed = false;
  while (pos < input.length) {
    const nextNl = input.indexOf("\n", pos);
    const lineEnd = nextNl === -1 ? input.length : nextNl;
    const line = input.slice(pos, lineEnd);
    const stripped = line.replace(/^(?:[ \t]*>[ \t]*)*[ \t]{0,3}/, "");
    let closeLen = 0;
    while (closeLen < stripped.length && stripped[closeLen] === ch) {
      closeLen++;
    }
    if (closeLen >= fenceLen && stripped.slice(closeLen).trim() === "") {
      closed = true;
      pos = lineEnd;
      break;
    }
    pos = nextNl === -1 ? input.length : nextNl + 1;
  }

  const isMathFence = lang === "math" && (closed || !isStreaming);
  return { end: pos, isMathFence };
}

/**
 * Run `normalizePlain` only on ordinary Markdown prose while preserving code fences, inline code,
 * and LaTeX math spans verbatim, and normalizing LaTeX delimiters for `remark-math` + `rehype-katex`.
 */
export function prepareMarkdownWithMath(
  input: string,
  normalizePlain: (text: string) => string,
  options?: { isStreaming?: boolean },
): ProtectedMarkdownResult {
  if (!input) return { content: "", hasMath: false };
  const isStreaming = Boolean(options?.isStreaming);

  // Ultra-fast path: no `$`, `\(`, `\[`, backticks, or `~~~` anywhere in the string.
  if (!FAST_MATH_OR_CODE_HINT_RE.test(input)) {
    return { content: normalizePlain(input), hasMath: false };
  }

  const sentinel = makeSentinel(input);
  const protectedTokens: string[] = [];
  // Track literal `$` tokens that should be escaped to `\$` ONLY if the document actually has math.
  const literalDollarTokenIds: number[] = [];
  // Track unclosed streaming `$$` tokens that should be escaped to `\$\$` ONLY if math is enabled.
  const streamingUnclosedDoubleDollarIds: number[] = [];

  const pushToken = (value: string): string => {
    const id = protectedTokens.length;
    protectedTokens.push(value);
    return `${sentinel.open}${id}${sentinel.close}`;
  };

  let out = "";
  let hasMath = false;
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    // 1. Fenced code block (``` or ~~~)
    if (ch === "`" || ch === "~") {
      const fence = matchFencedCodeBlock(input, i, isStreaming);
      if (fence) {
        if (fence.isMathFence) hasMath = true;
        out += pushToken(input.slice(i, fence.end));
        i = fence.end;
        continue;
      }
    }

    // 2. Inline code span (`...`)
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < len && input[i + tickLen] === "`") {
        tickLen++;
      }
      let j = i + tickLen;
      let matchedEnd = -1;
      while (j < len) {
        if (input[j] === "\n" && input[j + 1] === "\n") break;
        if (input[j] === "`") {
          let run = 0;
          while (j + run < len && input[j + run] === "`") run++;
          if (run === tickLen) {
            matchedEnd = j + run;
            break;
          }
          j += run;
          continue;
        }
        j++;
      }
      if (matchedEnd !== -1) {
        out += pushToken(input.slice(i, matchedEnd));
        i = matchedEnd;
        continue;
      }
      out += input.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // 3. Backslash escapes & `\[ ... \]` / `\( ... \)` LaTeX delimiters
    if (ch === "\\") {
      const next = input[i + 1];
      if (next === "\\" || next === "$") {
        out += input.slice(i, i + 2);
        i += 2;
        continue;
      }

      // 3a. Display math `\[ ... \]`
      if (next === "[") {
        let j = i + 2;
        let closeIdx = -1;
        while (j < len - 1) {
          if (input[j] === "\\" && input[j + 1] === "]") {
            if (countPrecedingBackslashes(input, j + 1) % 2 === 1) {
              closeIdx = j;
              break;
            }
          }
          j++;
        }
        if (closeIdx !== -1) {
          const inner = input.slice(i + 2, closeIdx);
          const charAfter = closeIdx + 2 < len ? input[closeIdx + 2] : "";
          if (looksLikeLatexDisplayBracket(inner, charAfter)) {
            const { formatted, consumeLeading } = formatDisplayMathBlock(input, i, closeIdx + 2, inner);
            if (consumeLeading > 0 && out.length >= consumeLeading) {
              out = out.slice(0, out.length - consumeLeading);
            }
            out += pushToken(formatted);
            hasMath = true;
            i = closeIdx + 2;
            continue;
          }
        }
        out += "\\[";
        i += 2;
        continue;
      }

      // 3b. Inline math `\( ... \)`
      if (next === "(") {
        let j = i + 2;
        let closeIdx = -1;
        const maxEnd = Math.min(len - 1, i + 2002);
        while (j < maxEnd) {
          if (input[j] === "\n" && input[j + 1] === "\n") break;
          if (input[j] === "\\" && input[j + 1] === ")") {
            if (countPrecedingBackslashes(input, j + 1) % 2 === 1) {
              closeIdx = j;
              break;
            }
          }
          j++;
        }
        if (closeIdx !== -1) {
          const inner = input.slice(i + 2, closeIdx);
          if (looksLikeLatexInlineParen(inner)) {
            const trimmed = inner.trim();
            // If inner contains `$` (e.g. `\(\$5\)`), use inline double-dollar so micromark parses it safely.
            const wrapped = trimmed.includes("$") ? `$$${trimmed}$$` : `$${trimmed}$`;
            out += pushToken(wrapped);
            hasMath = true;
            i = closeIdx + 2;
            continue;
          }
        }
        out += "\\(";
        i += 2;
        continue;
      }

      out += ch;
      i++;
      continue;
    }

    // 3.5 Runs of 3+ `$` (e.g. `$$$` in prose) — never a math delimiter, escape all if math exists elsewhere
    if (ch === "$" && input[i + 1] === "$" && input[i + 2] === "$") {
      while (i < len && input[i] === "$") {
        const id = protectedTokens.length;
        literalDollarTokenIds.push(id);
        out += pushToken("$");
        i++;
      }
      continue;
    }

    // 4. Double-dollar display math `$$ ... $$`
    if (ch === "$" && input[i + 1] === "$" && input[i + 2] !== "$") {
      let j = i + 2;
      let closeIdx = -1;
      while (j < len - 1) {
        if (input[j] === "$" && input[j + 1] === "$") {
          if (countPrecedingBackslashes(input, j) % 2 === 0) {
            closeIdx = j;
            break;
          }
        }
        j++;
      }
      if (closeIdx !== -1) {
        const inner = input.slice(i + 2, closeIdx);
        if (inner.trim().length > 0) {
          const { formatted, consumeLeading } = formatDisplayMathBlock(input, i, closeIdx + 2, inner);
          if (consumeLeading > 0 && out.length >= consumeLeading) {
            out = out.slice(0, out.length - consumeLeading);
          }
          out += pushToken(formatted);
          hasMath = true;
          i = closeIdx + 2;
          continue;
        }
      } else if (isStreaming) {
        const id = protectedTokens.length;
        streamingUnclosedDoubleDollarIds.push(id);
        out += pushToken("$$");
        i += 2;
        continue;
      }
      // Unclosed or empty `$$` — treat both dollars as literal if math exists elsewhere
      const id = protectedTokens.length;
      literalDollarTokenIds.push(id);
      out += pushToken("$");
      const id2 = protectedTokens.length;
      literalDollarTokenIds.push(id2);
      out += pushToken("$");
      i += 2;
      continue;
    }

    // 5. Single-dollar inline math `$ ... $`
    if (ch === "$" && input[i + 1] !== "$") {
      const charBeforeOpen = i > 0 ? input[i - 1] : "";
      const charAfterOpen = i + 1 < len ? input[i + 1] : "";
      const canOpen =
        Boolean(charAfterOpen) &&
        !isWhitespace(charAfterOpen) &&
        !(charBeforeOpen && isDigit(charBeforeOpen));

      if (canOpen) {
        let j = i + 1;
        const maxEnd = Math.min(len, i + 2001);
        let closeIdx = -1;
        let hasEscapedDollar = false;
        while (j < maxEnd) {
          const c = input[j];
          if (c === "\n") {
            if (input[j + 1] === "\n") break;
            if (input[j + 1] === "\r" && input[j + 2] === "\n") break;
            const afterNl = input.slice(j + 1, j + 4);
            if (afterNl === "```" || afterNl === "~~~") break;
          }
          if (c === "\\") {
            if (input[j + 1] === "$") {
              hasEscapedDollar = true;
              j += 2;
              continue;
            }
            if (input[j + 1] === "\\") {
              j += 2;
              continue;
            }
          }
          if (c === "$") {
            if (input[j + 1] === "$") break;
            closeIdx = j;
            break;
          }
          j++;
        }

        if (closeIdx !== -1) {
          const inner = input.slice(i + 1, closeIdx);
          const charBeforeClose = input[closeIdx - 1];
          const charAfterClose = closeIdx + 1 < len ? input[closeIdx + 1] : "";
          if (isValidSingleDollarMath(inner, charBeforeClose, charAfterClose)) {
            const wrapped = hasEscapedDollar ? `$$${inner}$$` : `$${inner}$`;
            out += pushToken(wrapped);
            hasMath = true;
            i = closeIdx + 1;
            continue;
          }
        }
      }

      // Not a valid math delimiter — keep as literal `$` (escaped to `\$` only if real math exists)
      const id = protectedTokens.length;
      literalDollarTokenIds.push(id);
      out += pushToken("$");
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  // If math is enabled in this message, escape non-math literal `$` and streaming unclosed `$$`
  // so `remark-math` never pairs currency/shell `$` with a real formula or flashes parse errors.
  if (hasMath) {
    for (const id of literalDollarTokenIds) {
      protectedTokens[id] = "\\$";
    }
    for (const id of streamingUnclosedDoubleDollarIds) {
      protectedTokens[id] = "\\$\\$";
    }
  }

  const normalized = normalizePlain(out);

  if (protectedTokens.length === 0) {
    return { content: normalized, hasMath };
  }

  // Restore all protected tokens in a single pass
  const escapedOpen = sentinel.open.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedClose = sentinel.close.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const restoreRe = new RegExp(`${escapedOpen}(\\d+)${escapedClose}`, "g");
  const restored = normalized.replace(restoreRe, (_, idxStr: string) => protectedTokens[Number(idxStr)] ?? "");

  return { content: restored, hasMath };
}

/** Fast hint check useful for tests or lightweight guards. */
export function hasPossibleMathHint(content: string): boolean {
  return Boolean(content) && FAST_MATH_ONLY_HINT_RE.test(content);
}
