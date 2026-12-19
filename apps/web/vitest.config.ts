import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    exclude: [".next/**", "dist/**", "node_modules/**"],
    environment: "node",
  },
});
