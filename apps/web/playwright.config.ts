import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT || "3199");
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 45_000,
  expect: {
    timeout: 12_000,
  },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 1280, height: 800 },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: `node e2e/e2e-server.mjs`,
    url: `${BASE_URL}/health/ready`,
    reuseExistingServer: !process.env.CI,
    timeout: 90_000,
    env: {
      ...process.env,
      E2E_PORT: String(PORT),
      E2E_NEXT_PORT: String(PORT + 1),
    },
  },
});
