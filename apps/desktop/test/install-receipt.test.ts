import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { consumeInstall, expectInstall } from "../src/install-receipt";

it("reports actual installed version once after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "memento-update-"));
  expect(consumeInstall(dir, "1.0.1")).toBeUndefined();
  expectInstall(dir, "1.0.2");
  expect(consumeInstall(dir, "1.0.1")?.title).toBe("更新版本待确认");
  expectInstall(dir, "1.0.2");
  expect(consumeInstall(dir, "1.0.2")?.title).toBe("更新成功");
  expect(consumeInstall(dir, "1.0.2")).toBeUndefined();
  rmdirSync(dir);
});
