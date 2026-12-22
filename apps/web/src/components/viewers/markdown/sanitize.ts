"use client";

import { useEffect, useState } from "react";
import type { Options as MarkdownOptions } from "react-markdown";
import remarkGfm from "remark-gfm";
import { checkForNewBuildNow } from "@/lib/build-update";
import type { createMathMarkerTransformer } from "@/lib/rehype-katex-local";

export type PluginList = NonNullable<MarkdownOptions["rehypePlugins"]>;
export type RemarkPluginList = NonNullable<MarkdownOptions["remarkPlugins"]>;
export type SanitizeSchema = import("rehype-sanitize").Options;

export type RawSanitizePlugins = {
  raw: () => ReturnType<typeof import("rehype-raw").default>;
  sanitize: () => ReturnType<typeof import("rehype-sanitize").default>;
  plugins: PluginList;
};

export type HighlightPlugins = {
  highlight: () => ReturnType<typeof import("./highlight").createFocusedHighlightTransformer>;
  plugins: PluginList;
};

export type RehypeExtras = {
  raw: RawSanitizePlugins["raw"];
  sanitize: RawSanitizePlugins["sanitize"];
  highlight: HighlightPlugins["highlight"];
  pluginsRaw: PluginList;
  pluginsHighlight: PluginList;
  pluginsBoth: PluginList;
};

export type MathPlugins = {
  remarkMath: typeof import("remark-math").default;
  katex: () => ReturnType<typeof createMathMarkerTransformer>;
  renderMath: (tex: string, displayMode: boolean) => string;
  remarkPlugins: RemarkPluginList;
};

export const REMARK_PLUGINS: RemarkPluginList = [remarkGfm];
export const EMPTY_REHYPE_PLUGINS: PluginList = [];
export const INLINE_HTML_RE = /<[a-zA-Z!/]/;
export const UNSAFE_URI_PROTOCOL_RE = /^\s*(?:javascript|vbscript|data):/i;
export const UNSAFE_MEDIA_PROTOCOL_RE = /^\s*(?:javascript|vbscript|data\s*:\s*(?:text\/html|image\/svg\+xml))/i;

const FORBIDDEN_MARKDOWN_TAGS = new Set([
  "iframe",
  "script",
  "object",
  "embed",
  "applet",
  "style",
  "form",
  "input",
  "textarea",
  "select",
  "button",
  "meta",
  "base",
  "link",
  "svg",
  "math",
  "noscript",
  "template",
  "frame",
  "frameset",
  "audio",
  "video",
  "canvas",
]);

const STRIP_MARKDOWN_TAGS = [
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "svg",
  "form",
  "textarea",
  "select",
  "button",
  "meta",
  "base",
  "link",
  "noscript",
  "template",
];

const EXTRA_SAFE_MARKDOWN_TAGS = ["mark", "abbr", "u"];
const FORBIDDEN_GLOBAL_ATTRS = new Set([
  "action",
  "encType",
  "method",
  "srcDoc",
  "srcdoc",
  "formAction",
  "formaction",
  "style",
]);

/**
 * Builds a strict rehype-sanitize schema for rendered Markdown:
 * - Blocks all active/form/embed/SVG elements, event handlers, srcdoc, and dangerous URI schemes.
 * - Preserves normal Markdown/GFM typography (<details>, <summary>, <sup>, <sub>, <kbd>, <table>, <mark>),
 *   code language/highlight classes, and remark-math classes before math.katex & rehype-highlight execute.
 */
export function buildMarkdownSanitizeSchema(base: SanitizeSchema): SanitizeSchema {
  const baseTags = (base.tagNames ?? []).filter((tag) => !FORBIDDEN_MARKDOWN_TAGS.has(tag));
  const tagNames = Array.from(new Set([...baseTags, ...EXTRA_SAFE_MARKDOWN_TAGS]));

  const nextAttributes: NonNullable<SanitizeSchema["attributes"]> = {};
  for (const [key, value] of Object.entries(base.attributes ?? {})) {
    if (key === "input" || FORBIDDEN_MARKDOWN_TAGS.has(key)) continue;
    if (key === "*") {
      nextAttributes[key] = (value ?? []).filter((entry) => {
        const attrName = Array.isArray(entry) ? entry[0] : entry;
        if (typeof attrName !== "string") return false;
        if (FORBIDDEN_GLOBAL_ATTRS.has(attrName) || /^on/i.test(attrName)) return false;
        return true;
      });
    } else {
      nextAttributes[key] = [...(value ?? [])];
    }
  }

  nextAttributes.code = [
    ["className", /^(?:language-[\w-]+|hljs(?:-[\w-]+)?|math-inline|math-display)$/],
  ];
  nextAttributes.span = [
    ...(nextAttributes.span ?? []),
    ["className", /^(?:math-inline|math-display|language-math|hljs(?:-[\w-]+)?)$/],
  ];
  nextAttributes.div = [
    ...(nextAttributes.div ?? []),
    ["className", /^(?:math-inline|math-display|language-math|hljs(?:-[\w-]+)?)$/],
  ];

  const nextRequired: NonNullable<SanitizeSchema["required"]> = {};
  for (const [key, value] of Object.entries(base.required ?? {})) {
    if (key === "input" || FORBIDDEN_MARKDOWN_TAGS.has(key)) continue;
    nextRequired[key] = { ...value };
  }

  return {
    ...base,
    tagNames,
    strip: STRIP_MARKDOWN_TAGS,
    attributes: nextAttributes,
    required: nextRequired,
    protocols: {
      cite: ["http", "https"],
      href: ["http", "https", "mailto"],
      longDesc: ["http", "https"],
      src: ["http", "https"],
    },
  };
}

let rawSanitizePlugins: RawSanitizePlugins | null = null;
let rawSanitizeLoading: Promise<RawSanitizePlugins> | null = null;

let highlightPlugins: HighlightPlugins | null = null;
let highlightLoading: Promise<HighlightPlugins> | null = null;

let rehypeExtras: RehypeExtras | null = null;
let rehypeExtrasLoading: Promise<RehypeExtras> | null = null;

export const loadOptionalStyle = (loader: () => Promise<unknown>): Promise<unknown> =>
  typeof window === "undefined" ? Promise.resolve() : loader().catch(() => undefined);

/** Independently load `rehype-raw` + `rehype-sanitize` without downloading the syntax highlighter. */
export function loadRawSanitize(): Promise<RawSanitizePlugins> {
  rawSanitizeLoading ??= Promise.all([
    import("rehype-raw"),
    import("rehype-sanitize"),
  ]).then(
    ([rawMod, sanitizeMod]) => {
      const rawTransformer = rawMod.default();
      const sanitizeTransformer = sanitizeMod.default(buildMarkdownSanitizeSchema(sanitizeMod.defaultSchema));
      const raw = () => rawTransformer;
      const sanitize = () => sanitizeTransformer;
      rawSanitizePlugins = {
        raw,
        sanitize,
        plugins: [raw, sanitize],
      };
      return rawSanitizePlugins;
    },
    (err) => {
      rawSanitizeLoading = null; // a chunk lost to a deploy loads again on the next mount
      throw err;
    },
  );
  return rawSanitizeLoading;
}

/** Independently load the focused `highlight.js` HAST transformer + CSS without pulling `rehype-raw`. */
export function loadHighlight(): Promise<HighlightPlugins> {
  highlightLoading ??= Promise.all([
    import("./highlight"),
    loadOptionalStyle(() => import("highlight.js/styles/github-dark.min.css")),
  ]).then(
    ([highlightMod]) => {
      const highlightTransformer = highlightMod.createFocusedHighlightTransformer();
      const highlight = () => highlightTransformer;
      highlightPlugins = {
        highlight,
        plugins: [highlight],
      };
      return highlightPlugins;
    },
    (err) => {
      highlightLoading = null; // a chunk lost to a deploy loads again on the next mount
      throw err;
    },
  );
  return highlightLoading;
}

/** Convenience loader that resolves both `loadRawSanitize()` and `loadHighlight()` (backwards-compatible). */
export function loadRehypeExtras(): Promise<RehypeExtras> {
  rehypeExtrasLoading ??= Promise.all([loadRawSanitize(), loadHighlight()]).then(
    ([rawSanitize, hl]) => {
      rehypeExtras = {
        raw: rawSanitize.raw,
        sanitize: rawSanitize.sanitize,
        highlight: hl.highlight,
        pluginsRaw: rawSanitize.plugins,
        pluginsHighlight: hl.plugins,
        pluginsBoth: [rawSanitize.raw, rawSanitize.sanitize, hl.highlight],
      };
      return rehypeExtras;
    },
    (err) => {
      rehypeExtrasLoading = null;
      throw err;
    },
  );
  return rehypeExtrasLoading;
}

export function useRawSanitize(needed: boolean): RawSanitizePlugins | null {
  const [loaded, setLoaded] = useState(rawSanitizePlugins);
  useEffect(() => {
    if (!needed || loaded) return;
    let alive = true;
    loadRawSanitize().then(
      (x) => alive && setLoaded(x),
      () => {
        // Stale open windows can hit 404 on old lazy chunks after a web rollout; self-heal via /build-id.
        void checkForNewBuildNow();
      },
    );
    return () => {
      alive = false;
    };
  }, [needed, loaded]);
  return needed ? (loaded ?? rawSanitizePlugins) : null;
}

export function useHighlight(needed: boolean): HighlightPlugins | null {
  const [loaded, setLoaded] = useState(highlightPlugins);
  useEffect(() => {
    if (!needed || loaded) return;
    let alive = true;
    loadHighlight().then(
      (x) => alive && setLoaded(x),
      () => {
        void checkForNewBuildNow();
      },
    );
    return () => {
      alive = false;
    };
  }, [needed, loaded]);
  return needed ? (loaded ?? highlightPlugins) : null;
}

export function useRehypeExtras(needed: boolean): RehypeExtras | null {
  const [extras, setExtras] = useState(rehypeExtras);
  useEffect(() => {
    if (!needed || extras) return;
    let alive = true;
    loadRehypeExtras().then(
      (x) => alive && setExtras(x),
      () => {
        void checkForNewBuildNow();
      },
    );
    return () => {
      alive = false;
    };
  }, [needed, extras]);
  return needed ? (extras ?? rehypeExtras) : null;
}

/** Reset cached module singletons (for unit tests verifying independent chunk loading). */
export function resetRehypeLoadersForTests(): void {
  rawSanitizePlugins = null;
  rawSanitizeLoading = null;
  highlightPlugins = null;
  highlightLoading = null;
  rehypeExtras = null;
  rehypeExtrasLoading = null;
}
