import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const here = dirname(fileURLToPath(import.meta.url));
const testDir = resolve(here, "test");
const SHARED_SERVICE_RE =
  /\bTEST_DB\b|from\s+["']\.\/helpers["']|\bMEMENTO_TEST_DATABASE_URL\b|\bMEMENTO_TEST_REDIS_URL\b/;

function splitTestFiles(): { unitFiles: string[]; dbFiles: string[] } {
  const unitFiles: string[] = [];
  const dbFiles: string[] = [];
  for (const name of readdirSync(testDir).sort()) {
    if (!name.endsWith(".test.ts")) continue;
    const rel = `test/${name}`;
    const src = readFileSync(resolve(testDir, name), "utf8");
    if (SHARED_SERVICE_RE.test(src)) dbFiles.push(rel);
    else unitFiles.push(rel);
  }
  return { unitFiles, dbFiles };
}

const hasSharedExternalServices = Boolean(
  process.env.MEMENTO_TEST_DATABASE_URL?.trim() || process.env.MEMENTO_TEST_REDIS_URL?.trim(),
);
const { unitFiles, dbFiles } = splitTestFiles();

// Pure unit tests never touch the shared test database/Redis and run in parallel forks.
// Route/integration tests rebuild one shared test database (`DROP SCHEMA public CASCADE`),
// so they run one file at a time when `MEMENTO_TEST_DATABASE_URL` / `MEMENTO_TEST_REDIS_URL` is set,
// and in parallel during local unit-only runs when external services are skipped.
export default defineConfig({
  root: here,
  test: hasSharedExternalServices
    ? {
        root: here,
        globalSetup: ["test/global-setup.ts"],
        exclude: ["dist/**", "node_modules/**"],
        projects: [
          {
            test: {
              name: "unit",
              root: here,
              include: unitFiles,
              exclude: ["dist/**", "node_modules/**"],
              pool: "forks",
              fileParallelism: true,
            },
          },
          {
            test: {
              name: "db",
              root: here,
              include: dbFiles,
              exclude: ["dist/**", "node_modules/**"],
              pool: "forks",
              fileParallelism: false,
              maxWorkers: 1,
            },
          },
        ],
      }
    : {
        root: here,
        include: ["test/**/*.test.ts"],
        exclude: ["dist/**", "node_modules/**"],
        pool: "forks",
        fileParallelism: true,
      },
});
