// Packaging filters shared by scripts/build.mjs and unit tests.

/**
 * Filter for copying `node-datachannel` (and its runtime dependencies) into `dist/node_modules/`.
 * Excludes C++/TS sources, build manifests, tests, docs, sourcemaps, type declarations, and dotfiles
 * while preserving runtime artifacts (`package.json`, `build/Release/**`, `prebuilds/**`, `dist/**`,
 * `lib/**`, native `.node` binaries, and `.js`/`.cjs`/`.mjs` entrypoints).
 */
export function shouldCopyNodeDatachannelFile(pkgRoot, srcPath) {
  const normalizedRoot = String(pkgRoot).replace(/[\\/]+$/, "");
  const rel = String(srcPath).slice(normalizedRoot.length).replace(/\\/g, "/");
  if (!rel || rel === "/") return true;
  // Exclude dotfiles/dotdirs (.github, .eslintrc.json, .prettierrc, .clang-format, .editorconfig, etc.)
  if (/\/\.[^/]+(\/|$)/.test(rel)) return false;
  // Exclude non-runtime source, test, docs, native vendored deps, scripts, TS types, and Debug build trees
  if (/^\/(src|test|tests|docs|deps|scripts)(\/|$)/i.test(rel)) return false;
  if (/^\/dist\/types(\/|$)/i.test(rel)) return false;
  if (/^\/build\/Debug(\/|$)/i.test(rel)) return false;
  // Exclude root build/bundler/test configuration manifests
  if (/^\/(CMakeLists\.txt|jest\.config\.[^/]+|rollup\.config\.[^/]+|tsconfig(\.[^/]+)?\.json)$/i.test(rel)) {
    return false;
  }
  // Exclude markdown documentation, sourcemaps, and TypeScript sources/declarations anywhere in the package
  if (/\.(md|map|d\.ts|ts|mts|cts)$/i.test(rel)) return false;
  return true;
}
