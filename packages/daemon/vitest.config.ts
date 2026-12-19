import { defineConfig } from "vitest/config";

const isWin = process.platform === "win32";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["dist/**", "node_modules/**"],
    ...(isWin
      ? {
          testTimeout: 15_000,
          hookTimeout: 15_000,
          pool: "forks",
          maxWorkers: 2,
        }
      : {}),
  },
});
