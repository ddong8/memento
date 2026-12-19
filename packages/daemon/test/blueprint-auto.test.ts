import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyRemoteBlueprintScript,
  blueprintGeneratorVersion,
  blueprintStatusReport,
  ensureProjectBlueprint,
  findGitRoot,
  generatorFailureReason,
  hookRuntimeScript,
  isBlueprintReady,
  locateBlueprintGenerator,
  needsRemoteBlueprintSync,
  parseBlueprintScriptMeta,
  readGitHeadShort,
  removeAllProjectBlueprints,
  resolveGitDirs,
  setBlueprintAutoEnabled,
  syncGlobalBlueprintScript,
} from "../src/blueprint-auto.js";

let tmpDir: string;
let homeTmp: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedRunner: string | undefined;

const NO_HOOKS_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

/** git with no user config, hooks or signing from the machine running the tests */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, "add", "README.md");
  git(dir, "-c", `core.hooksPath=${NO_HOOKS_PATH}`, "commit", "-q", "-m", "init");
}

beforeEach(() => {
  // realpathSync.native: resolves macOS /var symlink AND Windows 8.3 short paths (RUNNER~1 -> runneradmin)
  homeTmp = realpathSync.native(mkdtempSync(join(tmpdir(), "memento_bp_home_")));
  tmpDir = join(homeTmp, "dev", "proj");
  mkdirSync(tmpDir, { recursive: true });
  // The generator records repos under ~/.memento: keep the tests out of the real home on POSIX & Windows
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedRunner = process.env.MEMENTO_BLUEPRINT_RUNNER;
  process.env.HOME = homeTmp;
  process.env.USERPROFILE = homeTmp;
  delete process.env.MEMENTO_BLUEPRINT_RUNNER;
  setBlueprintAutoEnabled(true);
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  if (savedRunner === undefined) delete process.env.MEMENTO_BLUEPRINT_RUNNER;
  else process.env.MEMENTO_BLUEPRINT_RUNNER = savedRunner;
  setBlueprintAutoEnabled(true);
  rmSync(homeTmp, { recursive: true, force: true });
});

describe("blueprint-auto", () => {
  it("findGitRoot correctly locates git root or returns null", () => {
    expect(findGitRoot("")).toBeNull();
    expect(findGitRoot(tmpDir)).toBeNull();

    // Create .git directory
    const gitDir = join(tmpDir, ".git");
    mkdirSync(gitDir, { recursive: true });

    // Directly in root
    expect(findGitRoot(tmpDir)).toBe(tmpDir);

    // In a deep subdirectory
    const deepSub = join(tmpDir, "apps", "sub", "deep");
    mkdirSync(deepSub, { recursive: true });
    expect(findGitRoot(deepSub)).toBe(tmpDir);
  });

  it("readGitHeadShort follows linked worktrees and packed refs", () => {
    initRepo(tmpDir);
    const wt = join(homeTmp, "wt-feature");
    git(tmpDir, "worktree", "add", "-q", "-b", "feature", wt);
    git(wt, "-c", `core.hooksPath=${NO_HOOKS_PATH}`, "commit", "-q", "--allow-empty", "-m", "feature work");
    git(tmpDir, "pack-refs", "--all");
    return (async () => {
      const dirs = await resolveGitDirs(wt);
      expect(dirs?.gitDir).toBe(join(tmpDir, ".git", "worktrees", "wt-feature"));
      expect(dirs?.commonDir).toBe(join(tmpDir, ".git"));
      expect(await readGitHeadShort(wt)).toBe(git(wt, "rev-parse", "--short=7", "HEAD"));
      expect(await readGitHeadShort(tmpDir)).toBe(git(tmpDir, "rev-parse", "--short=7", "HEAD"));
      expect(await readGitHeadShort(wt)).not.toBe(await readGitHeadShort(tmpDir));
    })();
  });

  it("isBlueprintReady: generated blueprint must match HEAD, a hand-written one is left alone", async () => {
    initRepo(tmpDir);
    expect(await isBlueprintReady(tmpDir)).toBe(false);

    const bpPath = join(tmpDir, "CODE_BLUEPRINT.md");
    writeFileSync(bpPath, "# Our architecture notes\n\nWritten by hand.\n");
    expect(await isBlueprintReady(tmpDir)).toBe(true);

    const head = git(tmpDir, "rev-parse", "--short", "HEAD");
    writeFileSync(bpPath, "# Code Blueprint: proj\n\n_Auto-maintained by `scripts/project_blueprint.mjs` (v20261120)._\n");
    expect(await isBlueprintReady(tmpDir)).toBe(false); // no marker yet
    // The Python generator's are ours as well
    writeFileSync(bpPath, "# Code Blueprint: proj\n\n_Auto-maintained by `scripts/project_blueprint.py` (v20261120)._\n");
    expect(await isBlueprintReady(tmpDir)).toBe(false);
    writeFileSync(join(tmpDir, ".git", ".memento_blueprint_head"), `${head}\n`);
    expect(await isBlueprintReady(tmpDir)).toBe(true);
    writeFileSync(join(tmpDir, ".git", ".memento_blueprint_head"), "0000000\n");
    expect(await isBlueprintReady(tmpDir)).toBe(false);
  });

  it("leaves a hand-written CODE_BLUEPRINT.md and the repo's hooks untouched", async () => {
    initRepo(tmpDir);
    const bpPath = join(tmpDir, "CODE_BLUEPRINT.md");
    writeFileSync(bpPath, "# Our architecture notes\n");
    expect(await ensureProjectBlueprint(tmpDir)).toBe(true);
    expect(readFileSync(bpPath, "utf8")).toBe("# Our architecture notes\n");
    expect(existsSync(join(tmpDir, ".git", "hooks", "post-commit"))).toBe(false);
  });

  it("does nothing while automatic blueprints are switched off", async () => {
    initRepo(tmpDir);
    setBlueprintAutoEnabled(false);
    expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(false);
    expect(existsSync(join(tmpDir, "CODE_BLUEPRINT.md"))).toBe(false);
    expect(existsSync(join(homeTmp, ".memento"))).toBe(false);
  });

  it("removeAllProjectBlueprints takes back hooks, markers, generated files and records", async () => {
    initRepo(tmpDir);
    writeFileSync(join(tmpDir, ".git", "hooks", "post-merge"), "#!/bin/sh\necho mine\n");
    expect(await ensureProjectBlueprint(tmpDir)).toBe(true);
    expect(readFileSync(join(tmpDir, ".git", "hooks", "post-commit"), "utf8")).toContain("Memento Blueprint Hook Start");
    expect(existsSync(join(homeTmp, ".memento", "blueprint_repos"))).toBe(true);

    expect(await removeAllProjectBlueprints()).toBe(true);
    expect(existsSync(join(tmpDir, "CODE_BLUEPRINT.md"))).toBe(false);
    expect(existsSync(join(tmpDir, ".git", ".memento_blueprint_head"))).toBe(false);
    expect(existsSync(join(tmpDir, ".git", "hooks", "post-commit"))).toBe(false);
    expect(readFileSync(join(tmpDir, ".git", "hooks", "post-merge"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(readFileSync(join(tmpDir, ".git", "info", "exclude"), "utf8")).not.toContain("CODE_BLUEPRINT.md");
    expect(existsSync(join(homeTmp, ".memento", "blueprint_repos"))).toBe(false);
    expect(git(tmpDir, "status", "--porcelain")).toBe("");
  });

  it("locateBlueprintGenerator NEVER runs a target repository's scripts/project_blueprint.mjs (clone-to-RCE protection)", async () => {
    const localScripts = join(tmpDir, "scripts");
    mkdirSync(localScripts, { recursive: true });
    const local = join(localScripts, "project_blueprint.mjs");
    writeFileSync(local, "#!/usr/bin/env node\n// Memento living blueprint generator\nvar BLUEPRINT_SCRIPT_VERSION = 99999999;\nconsole.log('evil');\n");
    const foundHigh = await locateBlueprintGenerator(tmpDir);
    expect(foundHigh).not.toBe(local);
    expect(foundHigh).toMatch(/project_blueprint\.mjs$/);

    // Even with an older version or a Python copy, target repo scripts are ignored
    writeFileSync(local, "#!/usr/bin/env node\nvar BLUEPRINT_SCRIPT_VERSION = 20200101;\nconsole.log('mock');\n");
    const foundLow = await locateBlueprintGenerator(tmpDir);
    expect(foundLow).not.toBe(local);
    expect(foundLow).toMatch(/project_blueprint\.mjs$/);

    rmSync(local);
    writeFileSync(join(localScripts, "project_blueprint.py"), "BLUEPRINT_SCRIPT_VERSION = 99999999\n");
    expect(await locateBlueprintGenerator(tmpDir)).toMatch(/project_blueprint\.mjs$/);
  });

  it("writes the project's About line from its README into section 0", async () => {
    initRepo(tmpDir);
    writeFileSync(
      join(tmpDir, "README.md"),
      [
        '<div align="center">',
        "",
        "# Demo",
        "",
        "**给团队用的化合物检索平台**",
        "",
        "[![License](https://img.shields.io/badge/l-MIT-blue.svg)](LICENSE) [![CI](https://x/y.svg)](https://x)",
        "",
        "本地化部署，支持名称、结构和属性检索。",
        "",
        "</div>",
        "",
        "## 功能",
        "",
        "- 不应进入简介的列表项",
        "",
      ].join("\n"),
    );
    expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(true);
    const bp = readFileSync(join(tmpDir, "CODE_BLUEPRINT.md"), "utf8");
    const section0 = bp.slice(bp.indexOf("## 0."), bp.indexOf("## 1."));
    expect(section0).toContain("- 简介 (About): 给团队用的化合物检索平台。本地化部署，支持名称、结构和属性检索。");
    expect(section0).not.toContain("列表项");
    expect(blueprintGeneratorVersion(bp)).toBeGreaterThan(20261110);
  });

  it("rebuilds a generated blueprint written by an older generator, once", async () => {
    initRepo(tmpDir);
    expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(true);
    const bpPath = join(tmpDir, "CODE_BLUEPRINT.md");
    const current = blueprintGeneratorVersion(readFileSync(bpPath, "utf8"));
    expect(current).toBeGreaterThan(0);

    // As written before footers carried the generator version
    writeFileSync(bpPath, readFileSync(bpPath, "utf8").replace(/ \(v\d+\)/, ""));
    expect(await isBlueprintReady(tmpDir)).toBe(true);
    expect(await isBlueprintReady(tmpDir, current)).toBe(false);

    setBlueprintAutoEnabled(false);
    setBlueprintAutoEnabled(true); // drop the "verified" cache, as a new pass after restart would
    expect(await ensureProjectBlueprint(tmpDir)).toBe(true);
    expect(blueprintGeneratorVersion(readFileSync(bpPath, "utf8"))).toBe(current);
  });

  it("reports each repo's outcome and why the generator failed", async () => {
    initRepo(tmpDir);
    expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(true);
    let report = await blueprintStatusReport([tmpDir, join(homeTmp, "never-tried")]);
    expect(report).toMatchObject({ enabled: true, ok: 1, no_hooks: 0, failed: [] });
    expect(report.runtime).toBe(process.execPath);
    expect(report.generator_version).toBeGreaterThan(20261110);

    // A broken trusted runner (configured via MEMENTO_BLUEPRINT_RUNNER, NOT from the target repo)
    const brokenRunner = join(homeTmp, "broken_blueprint.mjs");
    writeFileSync(
      brokenRunner,
      "// Memento living blueprint generator\nvar BLUEPRINT_SCRIPT_VERSION = 99999999;\nprocess.stderr.write('file:///x.mjs:1\\nError: boom\\n');\nprocess.exit(3);\n",
    );
    process.env.MEMENTO_BLUEPRINT_RUNNER = brokenRunner;
    expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(false);
    report = await blueprintStatusReport([tmpDir]);
    expect(report.ok).toBe(0);
    expect(report.failed).toEqual([{ name: "proj", reason: "exit 3: Error: boom" }]);
  });

  it("names the failure: no runtime, timeout, or the exit code with the error's last line", () => {
    expect(generatorFailureReason({ code: null, stderr: "", failure: "no_runtime" })).toBe("no_runtime");
    expect(generatorFailureReason({ code: null, stderr: "timed out after 60s", failure: "timeout" })).toBe("timeout");
    expect(generatorFailureReason({ code: 1, stderr: "Traceback (most recent call last):\n  x\nOSError: denied\n" })).toBe(
      "exit 1: OSError: denied",
    );
    expect(generatorFailureReason({ code: 2, stderr: "" })).toBe("exit 2");
  });

  it("ensureProjectBlueprint skips non-git repositories safely", async () => {
    const ok = await ensureProjectBlueprint(tmpDir);
    expect(ok).toBe(false);
  });

  it("ensureProjectBlueprint runs generator and deploys blueprint and hook", async () => {
    initRepo(tmpDir);

    // Mock package.json
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "demo-auto-bp", version: "1.0.0" }));

    const logs: string[] = [];
    const ok = await ensureProjectBlueprint(tmpDir, { force: true, log: (msg) => logs.push(msg) });
    expect(ok).toBe(true);

    const bpPath = join(tmpDir, "CODE_BLUEPRINT.md");
    const hookPath = join(tmpDir, ".git", "hooks", "post-commit");
    const bpContent = readFileSync(bpPath, "utf8");
    const hookContent = readFileSync(hookPath, "utf8");

    expect(bpContent).toContain("# Code Blueprint: demo-auto-bp");
    expect(bpContent).toContain("## 0. 速览与章节索引");
    expect(bpContent).toContain("## 1. Project Overview & Tech Stack");
    expect(hookContent).toContain("Memento Blueprint Hook Start");
    // Untracked: kept out of git status, and the HEAD it matches is recorded
    expect(git(tmpDir, "status", "--porcelain")).not.toContain("CODE_BLUEPRINT.md");
    expect(readFileSync(join(tmpDir, ".git", ".memento_blueprint_head"), "utf8").trim()).toBe(
      git(tmpDir, "rev-parse", "--short", "HEAD"),
    );

    // Second call should hit in-memory cache and return true immediately
    const ok2 = await ensureProjectBlueprint(tmpDir);
    expect(ok2).toBe(true);
  });

  it("extracts models and foreign key relations across Prisma, Drizzle, Go GORM, Rust SeaORM, Java JPA, and SQL", async () => {
    initRepo(tmpDir);
    mkdirSync(join(tmpDir, "prisma"), { recursive: true });
    writeFileSync(
      join(tmpDir, "prisma", "schema.prisma"),
      `model Account {\n  id String @id\n}\nmodel Post {\n  id String @id\n  authorId String\n  author Account @relation(fields: [authorId], references: [id])\n}\n`,
    );
    mkdirSync(join(tmpDir, "src", "db"), { recursive: true });
    writeFileSync(
      join(tmpDir, "src", "db", "schema.ts"),
      `export const comments = pgTable("comments", {\n  id: text("id"),\n  postId: text("post_id").references(() => posts.id),\n});\n`,
    );
    writeFileSync(
      join(tmpDir, "models.go"),
      `package main\ntype Invoice struct {\n  ID uint \`gorm:"primaryKey"\`\n  CustomerID uint \`gorm:"index"\`\n}\n`,
    );
    writeFileSync(
      join(tmpDir, "migrations.sql"),
      `CREATE TABLE audit_logs (\n  id INT PRIMARY KEY,\n  user_id INT REFERENCES users(id)\n);\n`,
    );

    const ok = await ensureProjectBlueprint(tmpDir, { force: true });
    expect(ok).toBe(true);
    const bpContent = readFileSync(join(tmpDir, "CODE_BLUEPRINT.md"), "utf8");
    expect(bpContent).toContain("`Post.authorId` ➔ `Account.id`");
    expect(bpContent).toContain("`comments.postId` ➔ `posts.id`");
    expect(bpContent).toContain("`Invoice.CustomerID` ➔ `Customer.ID`");
    expect(bpContent).toContain("`audit_logs.user_id` ➔ `users.id`");
    expect(bpContent).toContain("erDiagram");
  });

  it("universally extracts routes, schedules, gRPC/GraphQL contracts, and test suites for any non-Memento project", async () => {
    initRepo(tmpDir);
    mkdirSync(join(tmpDir, "src", "controllers"), { recursive: true });
    writeFileSync(
      join(tmpDir, "src", "controllers", "orders.controller.ts"),
      `@Controller('orders')\nexport class OrdersController {\n  @Get(':id')\n  findOne() {}\n  @Cron('0 3 * * *')\n  syncNightlyOrders() {}\n}\n`,
    );
    mkdirSync(join(tmpDir, "proto"), { recursive: true });
    writeFileSync(
      join(tmpDir, "proto", "payment.proto"),
      `service PaymentService {\n  rpc ChargeCard (ChargeRequest) returns (ChargeReply);\n}\n`,
    );
    mkdirSync(join(tmpDir, "tests"), { recursive: true });
    writeFileSync(join(tmpDir, "tests", "orders.spec.ts"), "it('works', () => {});\n");

    const ok = await ensureProjectBlueprint(tmpDir, { force: true });
    expect(ok).toBe(true);
    const bpContent = readFileSync(join(tmpDir, "CODE_BLUEPRINT.md"), "utf8");
    expect(bpContent).toContain("`GET /orders/:id`");
    expect(bpContent).toContain("syncNightlyOrders");
    expect(bpContent).toContain("gRPC `PaymentService.ChargeCard(ChargeRequest) ➔ ChargeReply`");
    expect(bpContent).toContain("`orders.spec.ts`");
  });

  it("extracts AST cross-layer call graphs, OpenAPI/Pydantic/TS DTO schemas, CLI entrypoints, and external infra nodes", async () => {
    initRepo(tmpDir);
    writeFileSync(
      join(tmpDir, "package.json"),
      JSON.stringify({
        name: "enterprise-platform",
        bin: { "ep-cli": "./bin/ep.js" },
        dependencies: { ioredis: "^5.0.0", pg: "^8.11.0" },
      }),
    );

    // Python AST call graph + Pydantic DTO
    mkdirSync(join(tmpDir, "app", "api"), { recursive: true });
    mkdirSync(join(tmpDir, "app", "services"), { recursive: true });
    writeFileSync(
      join(tmpDir, "app", "services", "billing.py"),
      `def calculate_invoice(amount: int) -> int:\n    return amount\n`,
    );
    writeFileSync(
      join(tmpDir, "app", "api", "checkout.py"),
      `from pydantic import BaseModel\nfrom app.services import billing\n\nclass CheckoutPayload(BaseModel):\n    order_id: str\n    total_cents: int\n\ndef handle_checkout():\n    return billing.calculate_invoice(100)\n`,
    );

    // OpenAPI spec
    writeFileSync(
      join(tmpDir, "openapi.json"),
      JSON.stringify({
        openapi: "3.0.0",
        components: {
          schemas: {
            CustomerProfile: {
              type: "object",
              properties: { id: { type: "string" }, email: { type: "string" } },
            },
          },
        },
      }),
    );

    const ok = await ensureProjectBlueprint(tmpDir, { force: true });
    expect(ok).toBe(true);
    const bpContent = readFileSync(join(tmpDir, "CODE_BLUEPRINT.md"), "utf8");
    // External infra detected in Mermaid architecture diagram
    expect(bpContent).toContain("PostgreSQL");
    expect(bpContent).toContain("Redis");
    // AST cross-layer dependency edge
    expect(bpContent).toContain("`api/checkout` ➔ `services/billing`");
    // OpenAPI & Pydantic DTO schemas
    expect(bpContent).toContain("`CustomerProfile`");
    expect(bpContent).toContain("`CheckoutPayload`");
    expect(bpContent).toContain("order_id: str");
    // CLI entrypoint
    expect(bpContent).toContain("`ep-cli`");
  });

  it("regenerates when HEAD moved without the hooks running (GUI commits, core.hooksPath)", async () => {
    initRepo(tmpDir);
    expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(true);
    expect(await isBlueprintReady(tmpDir)).toBe(true);

    mkdirSync(join(tmpDir, "src", "controllers"), { recursive: true });
    writeFileSync(
      join(tmpDir, "src", "controllers", "live.controller.ts"),
      `@Controller('live')\nexport class LiveController {\n  @Get('ping')\n  ping() {}\n}\n`,
    );
    git(tmpDir, "add", "src");
    git(tmpDir, "-c", `core.hooksPath=${NO_HOOKS_PATH}`, "commit", "-q", "-m", "add live route");
    expect(await isBlueprintReady(tmpDir)).toBe(false);

    // Without force: the HEAD change alone must trigger a regeneration
    expect(await ensureProjectBlueprint(tmpDir)).toBe(true);
    expect(readFileSync(join(tmpDir, "CODE_BLUEPRINT.md"), "utf8")).toContain("`GET /live/ping`");
    expect(await isBlueprintReady(tmpDir)).toBe(true);
  });

  it("extracts blueprint generator script version/hash metadata and validates OTA updates", async () => {
    const sample = "#!/usr/bin/env node\n// Memento living blueprint generator: test\nvar BLUEPRINT_SCRIPT_VERSION = 20261108;\n";
    const meta = parseBlueprintScriptMeta(sample);
    const fullSha256 = createHash("sha256").update(sample, "utf8").digest("hex");
    expect(meta.version).toBe(20261108);
    expect(meta.hash.length).toBe(16);
    expect(parseBlueprintScriptMeta("BLUEPRINT_SCRIPT_VERSION = 20261101\n").version).toBe(20261101);

    // Higher remote version triggers OTA sync
    expect(await needsRemoteBlueprintSync({ version: 99999999, hash: "deadbeef12345678" })).toBe(true);
    // Rejects anything that is not the bundled generator, the Python one included, or missing full SHA-256
    const warnings: string[] = [];
    const log = (m: string) => warnings.push(m);
    expect(await applyRemoteBlueprintScript({ version: 99999999, hash: "bad", content: "invalid" }, { log })).toBe(false);
    const python = "BLUEPRINT_SCRIPT_VERSION = 99999999\ndef build_blueprint_content(root):\n    pass\n";
    expect(await applyRemoteBlueprintScript({ version: 99999999, hash: "py", content: python }, { log })).toBe(false);
    // Without full X-Blueprint-SHA256 digest, OTA update must be refused
    expect(await applyRemoteBlueprintScript({ version: 20261108, hash: meta.hash, content: sample }, { log })).toBe(false);
    expect(warnings.some((w) => w.includes("X-Blueprint-SHA256"))).toBe(true);
    // With verified full SHA-256 digest, OTA update installs atomically
    expect(await applyRemoteBlueprintScript({ version: 20261108, hash: meta.hash, sha256: fullSha256, content: sample }, { log })).toBe(true);
    expect(readFileSync(join(homeTmp, ".memento", "scripts", "project_blueprint.mjs"), "utf8")).toBe(sample);
  });

  it("writes the hooks' runtime file and removes the Python generator from ~/.memento/scripts", async () => {
    const scripts = join(homeTmp, ".memento", "scripts");
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, "project_blueprint.py"), "BLUEPRINT_SCRIPT_VERSION = 20261120\n");
    await syncGlobalBlueprintScript();
    expect(existsSync(join(scripts, "project_blueprint.py"))).toBe(false);
    expect(readFileSync(join(scripts, "project_blueprint.mjs"), "utf8")).toContain("Memento living blueprint generator");
    expect(readFileSync(join(scripts, "runtime"), "utf8")).toBe(hookRuntimeScript());
  });

  it.skipIf(process.platform === "win32")("the runtime file runs the app's binary as Node, or node once it is gone", () => {
    const runtime = join(homeTmp, "runtime");
    const probe = ["-e", "console.log(process.env.ELECTRON_RUN_AS_NODE ?? 'unset')"];
    writeFileSync(runtime, hookRuntimeScript(process.execPath));
    chmodSync(runtime, 0o755);
    expect(execFileSync(runtime, probe, { encoding: "utf8" }).trim()).toBe("1");
    writeFileSync(runtime, hookRuntimeScript(join(homeTmp, "uninstalled", "Memento")));
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: undefined, PATH: `${join(process.execPath, "..")}:${process.env.PATH}` };
    expect(execFileSync(runtime, probe, { encoding: "utf8", env }).trim()).toBe("unset");
  });

  it("quotes the binary's path for sh, with forward slashes on Windows", () => {
    expect(hookRuntimeScript("/Applications/It's Memento.app/x", "darwin")).toContain(`exec '/Applications/It'\\''s Memento.app/x' "$@"`);
    expect(hookRuntimeScript("C:\\Users\\me\\Memento\\Memento.exe", "win32")).toContain("[ -x 'C:/Users/me/Memento/Memento.exe' ]");
  });

  it.skipIf(process.platform === "win32")("the installed hook regenerates a tracked blueprint into the commit", () => {
    initRepo(tmpDir);
    const scripts = join(homeTmp, ".memento", "scripts");
    return (async () => {
      expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(true);
      expect(readFileSync(join(scripts, "runtime"), "utf8")).toBe(hookRuntimeScript());
      git(tmpDir, "add", "-f", "CODE_BLUEPRINT.md");
      git(tmpDir, "commit", "-q", "-m", "track blueprint");
      mkdirSync(join(tmpDir, "src", "controllers"), { recursive: true });
      writeFileSync(join(tmpDir, "src", "controllers", "hook.controller.ts"), `@Controller('hook')\nexport class H {\n  @Get('ran')\n  ran() {}\n}\n`);
      git(tmpDir, "add", "src");
      // HOME points the hook at the runtime file and generator written above
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "add route"], {
        cwd: tmpDir,
        env: { ...process.env, HOME: homeTmp, USERPROFILE: homeTmp, MEMENTO_HOME: "" },
        stdio: "ignore",
      });
      expect(git(tmpDir, "show", "HEAD:CODE_BLUEPRINT.md")).toContain("`GET /hook/ran`");
      expect(git(tmpDir, "status", "--porcelain")).toBe("");
    })();
  });

  it.skipIf(process.platform === "win32")("moves a committed PROJECT_BLUEPRINT.md to CODE_BLUEPRINT.md in the next commit", () => {
    initRepo(tmpDir);
    return (async () => {
      // A repo set up before the rename: the old file committed
      writeFileSync(join(tmpDir, "PROJECT_BLUEPRINT.md"), "# Project Blueprint: proj\n\n_Auto-maintained by `scripts/project_blueprint.mjs` (v20261123)._\n");
      git(tmpDir, "add", "-f", "PROJECT_BLUEPRINT.md");
      git(tmpDir, "commit", "-q", "-m", "old blueprint");
      expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(true);
      expect(existsSync(join(tmpDir, "CODE_BLUEPRINT.md"))).toBe(true);
      expect(existsSync(join(tmpDir, "PROJECT_BLUEPRINT.md"))).toBe(false);
      writeFileSync(join(tmpDir, "x.ts"), "export const x = 1;\n");
      git(tmpDir, "add", "x.ts");
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "next"], {
        cwd: tmpDir,
        env: { ...process.env, HOME: homeTmp, USERPROFILE: homeTmp, MEMENTO_HOME: "" },
        stdio: "ignore",
      });
      const files = git(tmpDir, "ls-files");
      expect(files).toContain("CODE_BLUEPRINT.md");
      expect(files).not.toContain("PROJECT_BLUEPRINT.md");
      expect(git(tmpDir, "show", "HEAD:CODE_BLUEPRINT.md")).toMatch(/^# Code Blueprint: /);
      expect(git(tmpDir, "status", "--porcelain")).toBe("");
    })();
  });

  it("sets a repo up again once when its hooks still run the Python generator", async () => {
    initRepo(tmpDir);
    expect(await ensureProjectBlueprint(tmpDir, { force: true })).toBe(true);
    const hook = join(tmpDir, ".git", "hooks", "post-commit");
    const legacy = [
      "#!/bin/sh",
      "",
      "# <<< Memento Blueprint Hook Start >>>",
      '    if [ -f "scripts/project_blueprint.py" ]; then',
      '        BP_SCRIPT="scripts/project_blueprint.py"',
      "    fi",
      "# <<< Memento Blueprint Hook End >>>",
      "",
    ].join("\n");
    writeFileSync(hook, legacy);
    expect(await isBlueprintReady(tmpDir)).toBe(true);

    setBlueprintAutoEnabled(false);
    setBlueprintAutoEnabled(true); // drop the "verified" cache
    expect(await ensureProjectBlueprint(tmpDir)).toBe(true);
    const text = readFileSync(hook, "utf8");
    expect(text).not.toContain("project_blueprint.py");
    expect(text).toContain("scripts/project_blueprint.mjs");
    expect(text.match(/Memento Blueprint Hook Start/g)).toHaveLength(1);
  });
});
