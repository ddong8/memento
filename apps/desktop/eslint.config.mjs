import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "dist-embedded/**", "node_modules/**", "assets/**", "build/**"] },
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
