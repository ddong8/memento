import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { prepareMarkdownWithMath } from "../src/lib/markdown-math";
import MarkdownViewer, { loadMathPlugins, loadRehypeExtras } from "../src/components/viewers/MarkdownViewer";
import { UserBubble } from "../src/components/ask/bubbles";

const renderMd = (content: string, extraProps?: { isStreaming?: boolean }) =>
  renderToString(createElement(MarkdownViewer, { content, ...extraProps }));

describe("prepareMarkdownWithMath preprocessor", () => {
  it("keeps plain currency amounts, shell vars, and escaped Markdown brackets untouched", () => {
    const cases = [
      "价格从 $100 涨到 $200，涨幅明显",
      "区间 $100-$200 或 $50/$80",
      "预算 $50 万到 $80 万",
      "运行 echo $HOME 和 $PATH",
      "路径 $HOME/$PATH/bin",
      "管道 credential-bootstrap-${sessionId}-${token} 与 ${HOME}/${PATH}",
      "价格 $100-$200，管道 credential-bootstrap-${sessionId}-${token}",
      '85 --destination "$BE_IMAGE:$CI_COMMIT_SHORT_SHA"\n97 --destination "$FE_IMAGE:$CI_COMMIT_SHORT_SHA"',
      "请参考 \\[1\\] 中的说明",
      "\\[TODO\\] 待办与 \\[可选\\] 项",
      "参数说明 \\(可选\\) 与步骤 \\(1\\)",
      "转义链接 \\[文档\\](https://example.com)",
      "行内代码 `$E = mc^2$` 与 `\\(x + y\\)`",
      "```bash\necho $HOME $PATH\n```",
      "```latex\n\\frac{a}{b}\n```",
    ];
    for (const sample of cases) {
      const res = prepareMarkdownWithMath(sample, (s) => s);
      expect(res.hasMath, sample).toBe(false);
      expect(res.content, sample).toBe(sample);
    }
  });

  it("isolates real inline math from surrounding currency or shell variables in the same paragraph", () => {
    const res1 = prepareMarkdownWithMath("商品售价 $500，折扣公式为 $f(x) = 0.8x$。", (s) => s);
    expect(res1.hasMath).toBe(true);
    expect(res1.content).toBe("商品售价 \\$500，折扣公式为 $f(x) = 0.8x$。");

    const res2 = prepareMarkdownWithMath("售价$500，公式为$f(x)=0.8x$。", (s) => s);
    expect(res2.hasMath).toBe(true);
    expect(res2.content).toBe("售价\\$500，公式为$f(x)=0.8x$。");

    const res3 = prepareMarkdownWithMath("路径 $HOME/$PATH 下有公式 $E = mc^2$", (s) => s);
    expect(res3.hasMath).toBe(true);
    expect(res3.content).toBe("路径 \\$HOME/\\$PATH 下有公式 $E = mc^2$");
  });

  it("protects math formulas from bold-stripping and prose normalization regexes", () => {
    const stripBold = (s: string) => s.replace(/\*\*([^\n*]+?)\*\*/g, "$1");
    const res = prepareMarkdownWithMath("**重点公式** $A^{**} + B^{**} = C^{**}$", stripBold);
    expect(res.hasMath).toBe(true);
    expect(res.content).toBe("重点公式 $A^{**} + B^{**} = C^{**}$");
  });

  it("expands standalone $$...$$ and \\[...\\] into multi-line display blocks while keeping table cells single-line", () => {
    const standalone = prepareMarkdownWithMath("$$E = mc^2$$", (s) => s);
    expect(standalone.hasMath).toBe(true);
    expect(standalone.content).toBe("$$\nE = mc^2\n$$");

    const bracket = prepareMarkdownWithMath("\\[ \\int_0^1 x^2\\,dx = \\frac{1}{3} \\]", (s) => s);
    expect(bracket.hasMath).toBe(true);
    expect(bracket.content).toBe("$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$");

    const table = prepareMarkdownWithMath("| 名称 | 公式 |\n| --- | --- |\n| 质能 | $$E = mc^2$$ |", (s) => s);
    expect(table.hasMath).toBe(true);
    expect(table.content).toContain("| 质能 | $$E = mc^2$$ |");
  });
});

describe("MarkdownViewer LaTeX rendering", () => {
  it("loads remark-math and rehype-katex lazily and caches singleton transformers", async () => {
    // Before loading math plugins, rendering a formula doesn't throw or crash
    const before = renderMd("质能方程 $E = mc^2$");
    expect(before).toContain("E = mc^2");
    expect(before).not.toContain('class="katex"');

    const loaded = await loadMathPlugins();
    expect(loaded.katex()).toBe(loaded.katex());
    expect(loaded.remarkPlugins).toHaveLength(2);
    expect(await loadMathPlugins()).toBe(loaded);
  });

  it("renders inline, display, bracket, paren, chemistry, matrix, and fenced math blocks via KaTeX", async () => {
    await loadMathPlugins();
    await loadRehypeExtras();

    const inlineHtml = renderMd("化学反应 $\\text{H}_2\\text{O}$ 与质能方程 \\(E = mc^2\\)");
    expect((inlineHtml.match(/class="katex"/g) || []).length).toBe(2);
    expect(inlineHtml).not.toContain("katex-error");

    const singleLineDisplay = renderMd("$$\\sum_{i=1}^n i = \\frac{n(n+1)}{2}$$");
    expect(singleLineDisplay).toContain("katex-display");
    expect(singleLineDisplay).not.toContain("katex-error");

    const bracketMatrix = renderMd("\\[\n\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}\n\\]");
    expect(bracketMatrix).toContain("katex-display");
    expect(bracketMatrix).not.toContain("katex-error");

    const fencedMath = renderMd("```math\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n```");
    expect(fencedMath).toContain("katex-display");
    expect(fencedMath).not.toContain("<pre");
    expect(fencedMath).not.toContain("hljs");

    const fencedLatexCode = renderMd("```latex\n\\frac{a}{b}\n```");
    expect(fencedLatexCode).not.toContain("katex-display");
    expect(fencedLatexCode).toContain("<pre");
  });

  it("coexists cleanly with rehype-raw HTML tags, inequalities (< >), tables, blockquotes, and code highlighting", async () => {
    await loadMathPlugins();
    await loadRehypeExtras();

    const mixed = [
      "按 <kbd>Ctrl</kbd> 验证 $a < b$ 与 $x<y$，单价 $100 到 $200，公式 $f(x)=2x$。",
      "",
      "> $$",
      "> x^2 + y^2 = r^2",
      "> $$",
      "",
      "| 项目 | 表达式 |",
      "| --- | --- |",
      "| 质能 | $$E = mc^2$$ |",
      "",
      "```python",
      "print(1)",
      "```",
    ].join("\n");

    const html = renderMd(mixed);
    expect(html).toMatch(/<kbd[^>]*>Ctrl<\/kbd>/);
    expect(html).toContain("$100 到 $200");
    expect(html).toContain("katex-display");
    expect(html).toContain("<table");
    expect(html).toContain("hljs-built_in");
    expect(html).not.toContain("katex-error");
  });

  it("avoids flashing red KaTeX parse errors on unclosed trailing $$ while streaming", async () => {
    await loadMathPlugins();
    const streamingHtml = renderMd("已知 $a^2 + b^2 = c^2$，继续推导：\n$$\n\\frac{a+b}{", { isStreaming: true });
    expect(streamingHtml).toContain('class="katex"');
    expect(streamingHtml).not.toContain("katex-error");
  });

  it("routes user bubbles containing LaTeX dollar formulas through MarkdownViewer", async () => {
    await loadMathPlugins();
    const html = renderToString(
      createElement(UserBubble, {
        index: 0,
        content: "请帮我推导 $E = mc^2$ 与 \\(a^2 + b^2 = c^2\\)",
      }),
    );
    expect((html.match(/class="katex"/g) || []).length).toBe(2);
    expect(html).not.toContain("var(--aurora-danger");
  });

  it("renders spaced inline math, digit-adjacent scientific notation, bare LaTeX environments, indented display math, table pipes, double-escaped delimiters, bare bracket display math, chemistry mhchem, and custom macros", async () => {
    await loadMathPlugins();
    await loadRehypeExtras();

    // 1. Spaced inline math (`$ E = mc^2 $`, `$ \Delta E $`) while still keeping currency untouched
    const spaced = renderMd("公式 $ E = mc^2 $ 与 $ \\Delta E $，单价 $100 到 $200。");
    expect((spaced.match(/class="katex"/g) || []).length).toBe(2);
    expect(spaced).toContain("$100 到 $200");
    expect(spaced).not.toContain("katex-error");

    // 2. Digit-adjacent scientific notation (`3$\sigma$`, `10$\mu$m`, `$sp^2$1`, `$\alpha$1`) without breaking currency ranges
    const digitAdj = renderMd("阈值 3$\\sigma$、10$\\mu$m、2$\\pi$，碳原子 $sp^2$1 与 $\\alpha$1，区间 $100-$200。");
    expect((digitAdj.match(/class="katex"/g) || []).length).toBe(5);
    expect(digitAdj).toContain("$100-$200");
    expect(digitAdj).not.toContain("katex-error");

    // 3. Unescaped `|` and `\|` inside math in GFM Markdown table cells
    const tablePipes = renderMd("| 指标 | 公式 |\n| --- | --- |\n| 条件概率 | $P(A | B)$ |\n| 范数 | $\\|x\\| + |y|$ |");
    expect(tablePipes).toContain("<table");
    expect((tablePipes.match(/class="katex"/g) || []).length).toBe(2);
    expect(tablePipes).not.toContain("katex-error");

    // 4. Bare LaTeX environments without `$$` (`\begin{equation}`, `\begin{align}`, `\begin{eqnarray}`)
    const bareEnv = renderMd(
      "\\begin{equation}\nE = mc^2\n\\end{equation}\n\n\\begin{align*}\na &= b + c \\\\\nd &= e + f\n\\end{align*}\n\n\\begin{eqnarray}\nx &=& 1\n\\end{eqnarray}",
    );
    expect((bareEnv.match(/class="katex-display"/g) || []).length).toBe(3);
    expect(bareEnv).not.toContain("katex-error");

    // 5. 4+ space indented display math & nested list display math never fall back to `<pre><code>`
    const indented = renderMd("    $$E = mc^2$$\n\n1. 第一层\n   - 第二层：\n      $$\\Delta E_{\\text{gap}} > 0$$");
    expect((indented.match(/class="katex-display"/g) || []).length).toBe(2);
    expect(indented).not.toContain("<pre");

    // 6. Double-escaped `\\( ... \\)` / `\\[ ... \\]` and standalone bare `[ \frac{...} ]`
    const extraDelims = renderMd("行内 \\\\( 2x + 1 \\\\) 与 \\(dx\\)\n\n\\\\[ \\frac{a}{b} \\\\]\n\n[\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n]");
    expect((extraDelims.match(/class="katex"/g) || []).length).toBe(4);
    expect((extraDelims.match(/class="katex-display"/g) || []).length).toBe(2);
    expect(extraDelims).not.toContain("katex-error");

    // 7. Chemistry mhchem (`\ce`, `\pu`) and common ML/math macros (`\mathbbm`, `\argmax`, `\argmin`)
    // Strictly verify mhchem actually expanded `\ce` / `\pu` (no red danger fallback span and no literal `\ce` error text)
    const chemAndMacros = renderMd("$\\ce{H2O + CO2 -> H2CO3}$，焓变 $\\pu{123 kJ/mol}$，指示函数 $\\mathbbm{1}_{x>0}$ 与 $\\argmax_u f(u)$");
    expect((chemAndMacros.match(/class="katex"/g) || []).length).toBe(4);
    expect(chemAndMacros).not.toContain("katex-error");
    expect(chemAndMacros).not.toContain("var(--aurora-danger");
    expect(chemAndMacros).not.toContain(">\\ce<");
    expect(chemAndMacros).not.toContain(">\\pu<");
  });

  it("keeps KaTeX display formulas horizontally scrollable on narrow mobile screens", () => {
    const css = readFileSync(join(__dirname, "../src/app/globals.css"), "utf8");
    expect(css).toContain(".prose .katex-display");
    expect(css).toContain("overflow-x: auto");
    expect(css).toContain("max-width: 100%");
    expect(css).toContain("-webkit-overflow-scrolling: touch");
  });
});
