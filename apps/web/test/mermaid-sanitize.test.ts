// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Config as DOMPurifyConfig } from "dompurify";

/**
 * Align happy-dom's Node.prototype accessors and Document.prototype.createNodeIterator with
 * standard browser DOM behavior so real DOMPurify 3.5.1 executes identically to Chromium/WebKit.
 */
function patchHappyDomForDomPurify() {
  const findGetter = (proto: object, prop: string) => {
    let cur: object | null = proto;
    while (cur && cur !== window.Node.prototype && cur !== Object.prototype) {
      const desc = Object.getOwnPropertyDescriptor(cur, prop);
      if (desc?.get) return desc.get;
      cur = Object.getPrototypeOf(cur);
    }
    return null;
  };

  for (const prop of ["nodeName", "textContent"]) {
    const nodeDesc = Object.getOwnPropertyDescriptor(window.Node.prototype, prop);
    const ctors: Array<new (...args: never[]) => Node> = [
      window.Element,
      window.Text,
      window.Comment,
      window.Document,
      window.DocumentFragment,
    ];
    const getters: Array<readonly [new (...args: never[]) => Node, () => unknown]> = [];
    for (const Ctor of ctors) {
      const getter = findGetter(Ctor.prototype, prop);
      if (getter) getters.push([Ctor, getter]);
    }

    Object.defineProperty(window.Node.prototype, prop, {
      configurable: true,
      get() {
        for (const [Ctor, getter] of getters) {
          if (this instanceof Ctor) return getter.call(this);
        }
        return nodeDesc?.get?.call(this);
      },
      set: nodeDesc?.set,
    });
  }

  const tpl = document.createElement("template");
  let proto: object | null = Object.getPrototypeOf(tpl.content.ownerDocument);
  while (proto && !Object.prototype.hasOwnProperty.call(proto, "createNodeIterator")) {
    proto = Object.getPrototypeOf(proto);
  }
  if (proto) {
    (proto as Document).createNodeIterator = function createLiveNodeIterator(
      root: Node,
      whatToShow = 0xffffffff,
    ): NodeIterator {
      const stack: Node[] = [root];
      return {
        root,
        referenceNode: root,
        pointerBeforeReferenceNode: true,
        whatToShow,
        filter: null,
        detach() {},
        previousNode: () => null,
        nextNode() {
          while (stack.length > 0) {
            const node = stack.pop()!;
            if (node !== root && !node.parentNode) continue;
            const children = node.childNodes;
            for (let i = children.length - 1; i >= 0; i--) {
              stack.push(children[i]!);
            }
            const bit = 1 << (node.nodeType - 1);
            if ((whatToShow & bit) !== 0) return node;
          }
          return null;
        },
      };
    };
  }
}

describe("sanitizeMermaidSvg (DOMPurify)", () => {
  let sanitizeMermaidSvg: (rawSvg: string) => string;
  let MERMAID_DOMPURIFY_CONFIG: DOMPurifyConfig;
  let domPurifyMod: { sanitize: (...args: unknown[]) => unknown };

  beforeAll(async () => {
    patchHappyDomForDomPurify();
    vi.resetModules();
    domPurifyMod = (await import("dompurify")).default as unknown as { sanitize: (...args: unknown[]) => unknown };
    const mod = await import("@/components/viewers/MermaidBlock");
    sanitizeMermaidSvg = mod.sanitizeMermaidSvg;
    MERMAID_DOMPURIFY_CONFIG = mod.MERMAID_DOMPURIFY_CONFIG;
  });

  it("uses DOMPurify with SVG + svgFilters profiles and forbids dangerous elements/attributes instead of regexes", () => {
    const sanitizeSpy = vi.spyOn(domPurifyMod, "sanitize");
    const sample = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    const result = sanitizeMermaidSvg(sample);
    expect(sanitizeSpy).toHaveBeenCalledWith(sample, MERMAID_DOMPURIFY_CONFIG);
    expect(result).toContain("<rect");
    sanitizeSpy.mockRestore();

    expect(MERMAID_DOMPURIFY_CONFIG.USE_PROFILES).toEqual({ svg: true, svgFilters: true });
    expect(MERMAID_DOMPURIFY_CONFIG.HTML_INTEGRATION_POINTS).toEqual({ foreignobject: true });
    expect(MERMAID_DOMPURIFY_CONFIG.FORBID_TAGS).toEqual(
      expect.arrayContaining(["script", "iframe", "object", "embed", "animate", "set", "use"]),
    );
    expect(MERMAID_DOMPURIFY_CONFIG.FORBID_ATTR).toEqual(
      expect.arrayContaining(["srcdoc", "formaction", "onbegin"]),
    );
  });

  it("strips script, iframe, animate/set/use, inline event handlers, and javascript/data URIs", () => {
    const dirty = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      '<g onclick="steal()" onerror="bad()"><rect width="10" height="10"/></g>',
      '<a xlink:href="javascript:alert(2)" href="javascript:alert(3)"><text>Label</text></a>',
      '<a href="data:text/html,<script>alert(4)</script>"><text>Data</text></a>',
      '<animate onbegin="alert(5)" attributeName="x"/>',
      '<set attributeName="href" to="javascript:alert(6)"/>',
      '<use href="data:text/html,<script>alert(7)</script>"/>',
      '<foreignObject onload="alert(8)" width="40" height="20"></foreignObject>',
      '<iframe src="https://evil.example" srcdoc="<script>alert(9)</script>"></iframe>',
      "<script>window.__xss = 1</script>",
      "</svg>",
    ].join("");

    const clean = sanitizeMermaidSvg(dirty);
    expect(clean).not.toMatch(/<script\b/i);
    expect(clean).not.toMatch(/<iframe\b/i);
    expect(clean).not.toMatch(/<animate\b/i);
    expect(clean).not.toMatch(/<set\b/i);
    expect(clean).not.toMatch(/<use\b/i);
    expect(clean).not.toMatch(/\bon(?:load|click|error|begin)\s*=/i);
    expect(clean).not.toMatch(/\bsrcdoc\s*=/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/data:text\/html/i);
    expect(clean).toContain('<rect width="10" height="10"');
    expect(clean).toContain("<text>Label</text>");
  });

  it("preserves normal diagram SVG structure, filters, defs, markers, and labels", () => {
    const normal =
      '<svg viewBox="0 0 100 100"><defs><marker id="arrow"><path d="M0,0 L10,5 L0,10 Z"/></marker><filter id="shadow"><feDropShadow dx="1" dy="1" stdDeviation="1"/></filter></defs><g class="node" filter="url(#shadow)"><rect width="80" height="30"/><text dominant-baseline="middle">Hello</text></g></svg>';
    const clean = sanitizeMermaidSvg(normal);
    expect(clean).toContain('viewBox="0 0 100 100"');
    expect(clean).toContain('<marker id="arrow">');
    expect(clean).toContain("<feDropShadow");
    expect(clean).toContain('class="node"');
    expect(clean).toContain('<rect width="80" height="30"');
    expect(clean).toContain('dominant-baseline="middle">Hello</text>');
  });

  it("returns empty string on empty input", () => {
    expect(sanitizeMermaidSvg("")).toBe("");
  });
});
