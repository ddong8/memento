import { defineConfig } from "vitest/config";

const isWin = process.platform === "win32";

export default defineConfig({
  test: {
    ...(isWin
      ? {
          testTimeout: 15_000,
          hookTimeout: 15_000,
          pool: "forks",
          poolOptions: {
            forks: {
              maxForks: 2,
            },
          },
        }
      : {}),
  },
});
