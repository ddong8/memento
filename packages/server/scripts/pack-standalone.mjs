#!/usr/bin/env node
/**
 * Packages the zero-Docker headless standalone Memento archive for the current platform:
 *   dist-standalone/memento-standalone-<platform>.tar.gz (macOS / Linux)
 *   dist-standalone/memento-standalone-<platform>.zip    (Windows)
 *
 * Expects apps/desktop/dist-embedded/ to be built first (`MEMENTO_BUNDLE_EMBEDDED=1 npm run build -w @memento/desktop`).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const EMBEDDED = join(REPO, "apps", "desktop", "dist-embedded");
const OUT_ROOT = join(REPO, "dist-standalone");
const PLAT = `${process.platform}-${process.arch}`;
const STAGE = join(OUT_ROOT, `memento-standalone-${PLAT}`);

if (!existsSync(join(EMBEDDED, "server", "main.mjs")) || !existsSync(join(EMBEDDED, "embedded-pg", "native"))) {
  throw new Error("请先构建完整内嵌产物（node packages/server/embedded/stage-embedded.mjs && npm run build -w web && MEMENTO_BUNDLE_EMBEDDED=1 npm run build -w @memento/desktop）");
}

rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
cpSync(EMBEDDED, STAGE, { recursive: true, dereference: false, verbatimSymlinks: true });
cpSync(join(HERE, "standalone.mjs"), join(STAGE, "standalone.mjs"));

if (process.platform !== "win32") {
  const checkSymlinks = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const target = readlinkSync(full);
        if (isAbsolute(target)) {
          throw new Error(`pack-standalone: 禁止绝对路径软链进入压缩包：${full} -> ${target}`);
        }
        if (!existsSync(resolve(dirname(full), target))) {
          throw new Error(`pack-standalone: 发现悬空软链：${full} -> ${target}`);
        }
      } else if (st.isDirectory()) {
        checkSymlinks(full);
      }
    }
  };
  checkSymlinks(STAGE);
}

function find7z() {
  for (const candidate of ["7z", "C:\\Program Files\\7-Zip\\7z.exe"]) {
    const res = spawnSync(candidate, ["i"], { stdio: "ignore", windowsHide: true });
    if (!res.error && res.status === 0) return candidate;
  }
  return null;
}

function findBsdtar() {
  const sysTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  for (const candidate of [sysTar, "tar"]) {
    const res = spawnSync(candidate, ["--version"], { encoding: "utf8", windowsHide: true });
    if (!res.error && res.status === 0 && /bsdtar/i.test(`${res.stdout ?? ""}${res.stderr ?? ""}`)) {
      return candidate;
    }
  }
  return null;
}

if (process.platform === "win32") {
  const stageName = `memento-standalone-${PLAT}`;
  writeFileSync(join(STAGE, "start.cmd"), "@echo off\r\nnode \"%~dp0standalone.mjs\" %*\r\n");
  const zipPath = join(OUT_ROOT, `${stageName}.zip`);
  rmSync(zipPath, { force: true });
  const sevenZip = find7z();
  const bsdtar = sevenZip ? null : findBsdtar();
  if (sevenZip) {
    execFileSync(sevenZip, ["a", "-tzip", "-mx=5", "-mmt=on", zipPath, stageName], { cwd: OUT_ROOT, stdio: "inherit" });
  } else if (bsdtar) {
    execFileSync(bsdtar, ["-a", "-cf", zipPath, "-C", OUT_ROOT, stageName], { stdio: "inherit" });
  } else {
    execFileSync("powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${STAGE}' -DestinationPath '${zipPath}'`], { stdio: "inherit" });
  }
  console.log(`[pack-standalone] ${zipPath} (${(statSync(zipPath).size / 1024 / 1024).toFixed(1)} MB)`);
} else {
  const startSh = join(STAGE, "start.sh");
  writeFileSync(startSh, "#!/usr/bin/env bash\nset -euo pipefail\ncd \"$(dirname \"$0\")\"\nexec node ./standalone.mjs \"$@\"\n");
  chmodSync(startSh, 0o755);
  const tarPath = join(OUT_ROOT, `memento-standalone-${PLAT}.tar.gz`);
  rmSync(tarPath, { force: true });
  execFileSync("tar", ["-czf", tarPath, "-C", OUT_ROOT, `memento-standalone-${PLAT}`], { stdio: "inherit" });
  console.log(`[pack-standalone] ${tarPath} (${(statSync(tarPath).size / 1024 / 1024).toFixed(1)} MB)`);
}
