// Lint for the TS server (it had none: CI only linted the web app). Errors are the kind that are bugs;
// style-ish rules warn so they can be cleaned up over time without blocking a deploy.
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "src/db/pulled/**", "db/**"] },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      "no-empty": ["error", { allowEmptyCatch: false }],
      "prefer-const": "warn",
      "no-useless-escape": "warn",
      "@typescript-eslint/no-non-null-asserted-optional-chain": "warn",
      "no-control-regex": "off",
    },
  },
);
