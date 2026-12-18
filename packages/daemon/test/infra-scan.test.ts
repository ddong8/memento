import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scanExternalInfra, scanSubsystems } from "../src/blueprint/scan.js";

it("ignores retired infrastructure in comments but detects active services", () => {
  const dir = mkdtempSync(join(tmpdir(), "infra-scan-"));
  try {
    writeFileSync(join(dir, "docker-compose.yml"), "# Celery removed\nservices:\n  redis: # celery broker\n    image: redis:7\n");
    mkdirSync(join(dir, "packages", "server"), { recursive: true });
    mkdirSync(join(dir, "server", ".venv"), { recursive: true });
    expect(scanSubsystems(dir).map(item => item.path)).toEqual(["packages/server"]);
    expect(scanExternalInfra(dir)).toEqual(["Redis"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
