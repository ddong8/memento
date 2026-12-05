/**
 * Linear-time LaTeX math preprocessor and code/math protection layer for MarkdownViewer.
 *
 * Goals:
 * 1. Normalize LaTeX delimiters (`\[...\]`, `\(...\)`, double-escaped `\\[...\\]` / `\\(...\\)`,
 *    standalone `$$...$$`, bare `\begin{equation|align|gather|...}...\end{...}`, standalone bare
 *    `[ \frac{...} ]`, and fenced ```` ```math ````) into forms that `remark-math` + `rehype-katex`
 *    render cleanly in the right display/inline mode.
 * 2. Support spaced inline math (`$ E = mc^2 $`, `$ \Delta E $`), digit-adjacent scientific
 *    notation (`3$\sigma$`, `10$\mu$m`, `$\alpha$1`), and unescaped `|` inside math within GFM
 *    Markdown table cells (`| 条件 | $P(A | B)$ |`).
 * 3. Protect fenced code blocks, inline code spans, and math spans from prose-normalization regexes
 *    (such as stripping double asterisks or collapsing indentation) and dedent 4+ space indented
 *    display blocks so CommonMark never turns them into `<pre><code>`.
 * 4. Avoid false positives on currency amounts (`$100` to `$200`, `$100-$200`), shell variables
 *    (`$HOME/$PATH`), and Markdown-escaped brackets/parens (`\[1\]`, `\(可选\)`).
 * 5. Prevent ugly red KaTeX parse errors on unclosed trailing `$$` blocks during live streaming.
 */

export interface ProtectedMarkdownResult {
  content: string;
  hasMath: boolean;
}

const FAST_MATH_OR_CODE_HINT_RE = /(?:\$|\\[\(\[a-zA-Z]|`|~~~)/;
const FAST_MATH_ONLY_HINT_RE = /(?:\$|\\[\(\[]|\\begin\{|```math\b|~~~math\b)/i;

const SINGLE_LETTER_TUPLE_RE = /^[A-Za-z](?:\s*,\s*[A-Za-z])+$/;
const SHORT_ALGEBRA_RE = /^(?:\d+[A-Za-z]|[d∂][a-zA-Z])$/;
const FUNC_CALL_RE = /^[A-Za-z][A-Za-z0-9_']*\([^()\n]{1,60}\)$/;
const LATEX_CMD_RE = /\\(?:[A-Za-z]+|[{}|,;:! ])/;
const EXPLICIT_LATEX_CMD_RE =
  /\\(?:frac|dfrac|tfrac|sum|prod|int|iint|iiint|oint|sqrt|Delta|Gamma|Lambda|Omega|Phi|Psi|Sigma|Theta|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|varphi|chi|psi|omega|mathbb|mathbbm|mathcal|mathbf|mathrm|mathit|mathsf|mathtt|boldsymbol|bm|text|operatorname|begin|left|right|bigl|bigr|Bigl|Bigr|nabla|partial|infty|approx|equiv|sim|simeq|cong|propto|le|leq|ge|geq|neq|ne|ll|gg|times|cdot|cdots|ldots|dots|pm|mp|to|rightarrow|leftarrow|leftrightarrow|Rightarrow|Leftarrow|Leftrightarrow|iff|implies|in|notin|subset|subseteq|supset|cup|cap|forall|exists|log|ln|exp|sin|cos|tan|lim|min|max|arg|sup|inf|ce|pu)\b/;
const STRONG_MATH_SIGNAL_RE = /\\(?:[A-Za-z]+)|[\^_{}=<>≈≠≤≥±×÷∑∫√∞∈∉⊂⊃∪∩∀∃∂∇]/;
const MATH_OP_RE = /[=^_{}<>+\-*/|≈≠≤≥±×÷∑∫√∞∈∉⊂⊃∪∩∀∃∂∇]/;
const BARE_IDENT_RE = /^[A-Za-z0-9_.:/-]+$/;
const ENV_VAR_INNER_RE = /^[A-Za-z_][A-Za-z0-9_/.:-]*$/;
const CURRENCY_PROSE_RE = /^\d[\d,.]*(?:[，。、；：！？;:!?]|\s+\S|,\s)/;
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const BARE_LATEX_ENV_RE =
  /^\\begin\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?|eqnarray\*?|split|cases|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|matrix|smallmatrix)\}/;

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAsciiIdentChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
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
  quotePrefix: string;
} {
  const bq = beforeOnLine.match(/^([ \t]*(?:>[ \t]*)+)/);
  const quotePrefix = bq ? bq[1].replace(/^[ \t]+/, "") : "";
  const isBlockStart = /^([ \t]*(?:>[ \t]*)*)((?:[-*+]|\d+[.)])[ \t]+)?$/.test(beforeOnLine);
  return { isBlockStart, quotePrefix };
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

/**
 * Inside GFM Markdown table rows, `remark-gfm` splits cells on unescaped `|` before `remark-math`
 * runs. Rewrite `\|` -> `\Vert ` and bare `|` -> `\vert ` inside math spans on table rows so both
 * the table and KaTeX render cleanly (preserving `\left\vert`, `\right\vert`, and `P(A \vert B)`).
 */
function escapePipesForTableMath(expr: string): string {
  if (!expr.includes("|")) return expr;
  let out = "";
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === "\\" && expr[i + 1] === "|") {
      out += "\\Vert ";
      i++;
      continue;
    }
    if (expr[i] === "|") {
      out += "\\vert ";
      continue;
    }
    out += expr[i];
  }
  return out;
}

/** Remove text inside `\text{...}` / `\mathrm{...}` / `\operatorname{...}` before checking for stray CJK prose. */
function stripLatexTextMacros(s: string): string {
  return s.replace(/\\(?:text|textrm|textbf|textit|mathrm|operatorname)\{[^{}]*\}/g, "");
}

/**
 * Format a display math body as a multi-line `$$\n...\n$$` block that `remark-math` always renders
 * in `displayMode`. Excess leading spaces (>= 4) are stripped so CommonMark never parses indented
 * display equations as `<pre><code>` blocks.
 */
function formatDisplayMathBlock(
  input: string,
  start: number,
  end: number,
  rawInner: string,
): { formatted: string; consumeLeading: number } {
  const lineStart = input.lastIndexOf("\n", start - 1) + 1;
  const beforeOnLine = input.slice(lineStart, start);
  const { isBlockStart, quotePrefix } = parseLineBlockPrefix(beforeOnLine);

  // Inside a blockquote (`> $$\n> ...\n> $$`), rawInner ends with the closing line's `> ` prefix.
  const cleanedInner = quotePrefix
    ? rawInner.replace(/\n[ \t]*(?:>[ \t]*)+$/, "")
    : rawInner;
  const trimmed = cleanedInner.trim();
  if (!trimmed) {
    return { formatted: input.slice(start, end), consumeLeading: 0 };
  }

  // Keep single-line math inside GFM table cells on one line so it never breaks table syntax.
  if (!cleanedInner.includes("\n") && isInsideTableRow(input, start, end)) {
    return { formatted: `$$${escapePipesForTableMath(trimmed)}$$`, consumeLeading: 0 };
  }

  const nextNl = input.indexOf("\n", end);
  const afterOnLine = input.slice(end, nextNl === -1 ? input.length : nextNl);

  const bodyLines = trimmed.split("\n").map((line) => {
    if (!quotePrefix) return line.trimStart();
    if (line.trimStart().startsWith(">")) return line.trimStart();
    return quotePrefix + line.trimStart();
  });

  // Absorb pure leading spaces on the line so 4+ space indented `$$...$$` never turns into `<pre><code>`.
  const pureIndentOnly = isBlockStart && /^[ \t]+$/.test(beforeOnLine);
  const leadingBreak = isBlockStart ? "" : `\n${quotePrefix}`;
  const trailingBreak = afterOnLine.trim().length > 0 ? `\n${quotePrefix}` : "";

  const formatted = `${leadingBreak}$$\n${bodyLines.join("\n")}\n${quotePrefix}$$${trailingBreak}`;
  return { formatted, consumeLeading: pureIndentOnly ? beforeOnLine.length : 0 };
}

/** Distinguish real LaTeX `\( ... \)` from Markdown-escaped parentheses like `\(可选\)` or `\(1\)`. */
function looksLikeLatexInlineParen(rawInner: string): boolean {
  const s = rawInner.trim();
  if (!s) return false;
  if (LATEX_CMD_RE.test(s)) return true;
  if (/^[A-Za-z]$/.test(s)) return true;
  if (SHORT_ALGEBRA_RE.test(s)) return true;
  if (SINGLE_LETTER_TUPLE_RE.test(s)) return true;
  if (FUNC_CALL_RE.test(s)) return true;
  // Bare hyphenated word or pure numbers/CJK without real math operators are escaped prose parens
  if (BARE_IDENT_RE.test(s) && !/[_^]/.test(s)) return false;
  if (MATH_OP_RE.test(s)) {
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
  if (SHORT_ALGEBRA_RE.test(s)) return true;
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

/**
 * Validate a candidate `$ ... $` single-dollar inline math span against currency and shell-var
 * false positives, while still allowing spaced math (`$ E = mc^2 $`, `$ \Delta E $`) and
 * digit-adjacent scientific notation (`3$\sigma$`, `10$\mu$m`, `$\alpha$1`, `$sp^2$1`).
 */
function isValidSingleDollarMath(
  inner: string,
  charBeforeOpen: string,
  charAfterClose: string,
): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;

  const hasLeadingSpace = isWhitespace(inner[0]);
  const hasTrailingSpace = isWhitespace(inner[inner.length - 1]);
  const hasStrongMath = STRONG_MATH_SIGNAL_RE.test(trimmed);
  const hasLatexCmd = LATEX_CMD_RE.test(trimmed);
  const hasUnwrappedCjk = CJK_RE.test(stripLatexTextMacros(trimmed));

  // If spaces hug the `$` delimiters (`$ E = mc^2 $` or `$100 到 $200`), require strong math signal
  // and no raw CJK prose outside `\text{...}` so currency spans never get misread as formulas.
  if (hasLeadingSpace || hasTrailingSpace) {
    if (!hasStrongMath && !FUNC_CALL_RE.test(trimmed)) return false;
    if (hasUnwrappedCjk) return false;
    if (charAfterClose && isDigit(charAfterClose) && !hasLatexCmd) return false;
    if (CURRENCY_PROSE_RE.test(trimmed) && !hasLatexCmd) return false;
    return true;
  }

  // Digit immediately before opening `$` (e.g. `3$\sigma$`, `10$\mu$m`, `2$\pi$`): allow when
  // the inner content is genuinely mathematical (not a stray closing currency `$`).
  if (charBeforeOpen && isDigit(charBeforeOpen)) {
    if (!hasStrongMath && !/^[A-Za-z]$/.test(trimmed) && !FUNC_CALL_RE.test(trimmed)) {
      return false;
    }
    if (hasUnwrappedCjk) return false;
  }

  // Digit immediately after closing `$`: blocks `$100-$200`, `$50到$80`, `$5,$10`, while allowing
  // scientific suffixes like `$sp^2$1` and `$\alpha$1` that carry explicit LaTeX structure.
  if (charAfterClose && isDigit(charAfterClose)) {
    const looksLikeCurrencyStart = /^\d[\d,.]*(?:[+\-*/~，。、；：！？万亿千百]|$)/.test(trimmed);
    if (looksLikeCurrencyStart || !hasStrongMath || hasUnwrappedCjk) {
      return false;
    }
  }

  // Reject JS/shell template interpolations like `${sessionId}-${token}` or `${HOME}/${PATH}`
  // while keeping genuine braced LaTeX like `${x}^2$` or `${\alpha}$`.
  if (
    /^\{[A-Za-z_][A-Za-z0-9_.-]*\}(?:[^^_\\]|$)/.test(trimmed) &&
    !hasLatexCmd &&
    !/[\^_=<>]/.test(trimmed)
  ) {
    return false;
  }

  // Reject cross-line shell variable pairings like `"$CI_COMMIT_SHORT_SHA"\n97 --destination "$FE_IMAGE`
  if (
    inner.includes("\n") &&
    /^[A-Z_][A-Z0-9_]{1,}["'/:,\s]/.test(trimmed) &&
    !hasLatexCmd
  ) {
    return false;
  }

  // Reject shell / env var pairs like `$HOME/$PATH`, `$HOME$PATH`, `$foo/$bar`
  if (charAfterClose && isAsciiIdentChar(charAfterClose)) {
    if (trimmed.length >= 2 && ENV_VAR_INNER_RE.test(trimmed)) return false;
    if (CURRENCY_PROSE_RE.test(trimmed) && !/[\\=+\-*/^_<>]/.test(trimmed)) return false;
  }

  // Reject currency-followed-by-prose like `售价$500，公式为$f(x)=0.8x$` or
  // `价格 $100-$200，管道 credential-bootstrap-${sessionId}-${token}` (where prose hyphens `-` appear).
  if (CURRENCY_PROSE_RE.test(trimmed) && (hasUnwrappedCjk || !/[\\=+\-*/^_<>]/.test(trimmed))) return false;
  if (hasUnwrappedCjk && !hasLatexCmd && !/[=^_<>≈≠≤≥±×÷∑∫√∞∈∉⊂⊃∪∩∀∃∂∇]/.test(trimmed)) return false;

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
 * Match a standalone bare `[ ... ]` display formula block (produced by some LLMs when the leading
 * backslash of `\[ ... \]` gets stripped). Only matches when the block stands alone on its line(s),
 * is not a Markdown link (`[...](...)`), and explicitly contains a LaTeX math command.
 */
function matchBareBracketDisplayMath(input: string, i: number): { end: number; inner: string } | null {
  const lineStart = input.lastIndexOf("\n", i - 1) + 1;
  const before = input.slice(lineStart, i);
  if (!/^[ \t]*(?:>[ \t]*)*$/.test(before)) return null;

  let depth = 0;
  let j = i;
  const maxEnd = Math.min(input.length, i + 4000);
  while (j < maxEnd) {
    const c = input[j];
    if (c === "\\" && j + 1 < maxEnd) {
      j += 2;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) {
        const end = j + 1;
        const nextChar = end < input.length ? input[end] : "";
        if (nextChar === "(" || nextChar === "[" || nextChar === ":") return null;
        const nextNl = input.indexOf("\n", end);
        const after = input.slice(end, nextNl === -1 ? input.length : nextNl);
        if (after.trim() !== "") return null;
        const inner = input.slice(i + 1, j);
        if (!EXPLICIT_LATEX_CMD_RE.test(inner)) return null;
        return { end, inner };
      }
    }
    j++;
  }
  return null;
}

/**
 * Run `normalizePlain` only on ordinary Markdown prose while preserving code fences, inline code,
 * and LaTeX math spans verbatim, and normalizing LaTeX delimiters for `remark-math` + `rehype-katex`.
 */
export function prepareMarkdownWithMath(
  rawInput: string,
  normalizePlain: (text: string) => string,
  options?: { isStreaming?: boolean },
): ProtectedMarkdownResult {
  if (!rawInput) return { content: "", hasMath: false };
  // Normalize Windows CRLF so workbench `.md` files and Windows transcripts parse identically.
  const input = rawInput.includes("\r") ? rawInput.replace(/\r\n?/g, "\n") : rawInput;
  const isStreaming = Boolean(options?.isStreaming);

  // Ultra-fast path: no `$`, `\`, backticks, or `~~~` anywhere in the string.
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

    // 2.5 Standalone bare `[ \frac{...} ]` display formula block (LLM-stripped backslash)
    if (ch === "[") {
      const bare = matchBareBracketDisplayMath(input, i);
      if (bare) {
        const { formatted, consumeLeading } = formatDisplayMathBlock(input, i, bare.end, bare.inner);
        if (consumeLeading > 0 && out.length >= consumeLeading) {
          out = out.slice(0, out.length - consumeLeading);
        }
        out += pushToken(formatted);
        hasMath = true;
        i = bare.end;
        continue;
      }
    }

    // 3. Backslash escapes, `\[...\]` / `\(...\)`, double-escaped `\\[...\\]` / `\\(...\\)`, and bare `\begin{...}`
    if (ch === "\\") {
      const next = input[i + 1];

      // 3.0 Double-escaped `\\[ ... \\]` or `\\( ... \\)` (produced by some JSON/agent pipelines)
      if (next === "\\" && (input[i + 2] === "[" || input[i + 2] === "(")) {
        const openBracket = input[i + 2];
        const closeBracket = openBracket === "[" ? "]" : ")";
        const maxEnd = openBracket === "[" ? len - 2 : Math.min(len - 2, i + 2003);
        let j = i + 3;
        let closeIdx = -1;
        while (j < maxEnd) {
          if (openBracket === "(" && input[j] === "\n" && input[j + 1] === "\n") break;
          if (input[j] === "\\" && input[j + 1] === "\\" && input[j + 2] === closeBracket) {
            closeIdx = j;
            break;
          }
          j++;
        }
        if (closeIdx !== -1) {
          const inner = input.slice(i + 3, closeIdx);
          const charAfter = closeIdx + 3 < len ? input[closeIdx + 3] : "";
          const valid =
            openBracket === "["
              ? looksLikeLatexDisplayBracket(inner, charAfter)
              : looksLikeLatexInlineParen(inner);
          if (valid) {
            if (openBracket === "[") {
              const { formatted, consumeLeading } = formatDisplayMathBlock(input, i, closeIdx + 3, inner);
              if (consumeLeading > 0 && out.length >= consumeLeading) {
                out = out.slice(0, out.length - consumeLeading);
              }
              out += pushToken(formatted);
            } else {
              let trimmed = inner.trim();
              if (!trimmed.includes("\n") && isInsideTableRow(input, i, closeIdx + 3)) {
                trimmed = escapePipesForTableMath(trimmed);
              }
              out += pushToken(trimmed.includes("$") ? `$$${trimmed}$$` : `$${trimmed}$`);
            }
            hasMath = true;
            i = closeIdx + 3;
            continue;
          }
        }
      }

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
            let trimmed = inner.trim();
            if (!trimmed.includes("\n") && isInsideTableRow(input, i, closeIdx + 2)) {
              trimmed = escapePipesForTableMath(trimmed);
            }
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

      // 3c. Bare LaTeX display environments `\begin{equation}...\end{equation}`, `\begin{align}...\end{align}`, etc.
      if (next === "b" && input.startsWith("\\begin{", i)) {
        const envMatch = input.slice(i, i + 40).match(BARE_LATEX_ENV_RE);
        if (envMatch) {
          const envName = envMatch[1];
          const endTag = `\\end{${envName}}`;
          const closeIdx = input.indexOf(endTag, i + envMatch[0].length);
          if (closeIdx !== -1) {
            const endPos = closeIdx + endTag.length;
            let body = input.slice(i, endPos);
            // KaTeX does not support deprecated `eqnarray`/`eqnarray*`; map cleanly to `aligned`.
            if (envName === "eqnarray" || envName === "eqnarray*") {
              body = body
                .replace(/^\\begin\{eqnarray\*?\}/, "\\begin{aligned}")
                .replace(/\\end\{eqnarray\*?\}$/, "\\end{aligned}");
            }
            const { formatted, consumeLeading } = formatDisplayMathBlock(input, i, endPos, body);
            if (consumeLeading > 0 && out.length >= consumeLeading) {
              out = out.slice(0, out.length - consumeLeading);
            }
            out += pushToken(formatted);
            hasMath = true;
            i = endPos;
            continue;
          }
        }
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
      // Allow opening `$` even with a leading space (`$ E = mc^2 $`) or leading digit (`3$\sigma$`),
      // and rely on `isValidSingleDollarMath` to reject currency amounts and prose spans accurately.
      const canOpen = Boolean(charAfterOpen) && charAfterOpen !== "\n";

      if (canOpen) {
        let j = i + 1;
        const maxEnd = Math.min(len, i + 2001);
        let closeIdx = -1;
        let hasEscapedDollar = false;
        while (j < maxEnd) {
          const c = input[j];
          if (c === "\n") {
            if (input[j + 1] === "\n") break;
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
          const charAfterClose = closeIdx + 1 < len ? input[closeIdx + 1] : "";
          if (isValidSingleDollarMath(inner, charBeforeOpen, charAfterClose)) {
            let cleanInner = inner.trim();
            if (!cleanInner.includes("\n") && isInsideTableRow(input, i, closeIdx + 1)) {
              cleanInner = escapePipesForTableMath(cleanInner);
            }
            const wrapped = hasEscapedDollar ? `$$${cleanInner}$$` : `$${cleanInner}$`;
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
