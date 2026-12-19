import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { logDesktopDiagIfUnexpected } from "./diag-log";

const marker = (dir: string) => join(dir, "pending-install.json");

export function expectInstall(dir: string, version: string) {
  try {
    writeFileSync(marker(dir), JSON.stringify({ version }), "utf8");
  } catch (err) {
    logDesktopDiagIfUnexpected("updater.expect_install_write", err);
  }
}

export function consumeInstall(dir: string, running: string) {
  try {
    const { version } = JSON.parse(readFileSync(marker(dir), "utf8"));
    unlinkSync(marker(dir));
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return;
    return version === running
      ? { title: "更新成功", body: "当前运行 Memento " + running }
      : { title: "更新版本待确认", body: "当前运行 " + running + "，预期 " + version + "。请在托盘中检查更新。" };
  } catch (err) {
    logDesktopDiagIfUnexpected("updater.consume_install_read", err, undefined, { ignoreSyntaxError: true });
  }
}
