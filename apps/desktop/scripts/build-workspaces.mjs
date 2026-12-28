// Cross-platform builder for desktop's sibling workspaces (@memento/daemon, @memento/mcp, @memento/server).
// Runs @memento/core first when its dist output is missing, then builds @memento/daemon and @memento/mcp
// concurrently, and finally @memento/server (which imports @memento/mcp for remote Streamable HTTP MCP).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = join(desktopRoot, "../..");

function runWorkspaceBuild(workspace) {
  return new Promise((resolve, reject) => {
    const npmExecPath = process.env.npm_execpath;
    const useNodeNpmCli = typeof npmExecPath === "string" && /\.(c|m)?js$/i.test(npmExecPath) && existsSync(npmExecPath);
    const command = useNodeNpmCli ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
    const args = useNodeNpmCli
      ? [npmExecPath, "run", "build", "-w", workspace]
      : ["run", "build", "-w", workspace];
    const child = spawn(command, args, {
      cwd: repoRoot,
      stdio: "inherit",
      shell: !useNodeNpmCli && process.platform === "win32",
    });
    child.on("error", (err) => reject(new Error(`Failed to start build for ${workspace}: ${err.message}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Workspace build failed for ${workspace} (code=${code ?? "null"}, signal=${signal ?? "null"})`));
    });
  });
}

if (!existsSync(join(repoRoot, "packages/core/dist/index.js"))) {
  await runWorkspaceBuild("@memento/core");
}

await Promise.all([
  runWorkspaceBuild("@memento/daemon"),
  runWorkspaceBuild("@memento/mcp"),
]);
await runWorkspaceBuild("@memento/server");
