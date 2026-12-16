// Remote directory browsing & folder creation on online devices:
// uses native WS RPC (`fs_list_dir_req` / `fs_mkdir_req`) on daemons advertising `fs_browse`,
// and falls back seamlessly to ephemeral shell scripts on older daemons so existing machines work immediately.
import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import type { Deps } from "../context";
import { HttpError } from "../http";
import { runEphemeralShell } from "../routes/git-review";
import type { MachineRow } from "./device-merge";
import { deviceHasFeature, getCachedDeviceCapabilities } from "./device-reports";
import { wsManager } from "./ws-manager";

export interface RemoteDirEntry {
  name: string;
  path: string;
  has_git?: boolean;
}

export interface RemoteDirRoot {
  label: string;
  path: string;
}

export interface RemoteDirListResponse {
  ok: boolean;
  path: string;
  parent: string | null;
  platform: string;
  sep: string;
  home: string;
  roots: RemoteDirRoot[];
  entries: RemoteDirEntry[];
  truncated?: boolean;
  error?: string;
}

export interface RemoteDirCreateResponse {
  ok: boolean;
  path: string;
  name: string;
  parent: string;
  created: boolean;
  error?: string;
}

const INVALID_DIR_NAME_RE = /[<>:"/\\|?*\u0000-\u001f]/;

export function validateRemoteDirName(rawName: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = rawName.trim();
  if (!name) return { ok: false, error: "目录名不能为空" };
  if (name === "." || name === "..") return { ok: false, error: "目录名不能为 . 或 .." };
  if (name.length > 180) return { ok: false, error: "目录名过长（最多 180 个字符）" };
  if (INVALID_DIR_NAME_RE.test(name)) return { ok: false, error: "目录名不能包含 / \\ : * ? \" < > | 等非法字符" };
  if (/[.\s]$/.test(name)) return { ok: false, error: "目录名不能以空格或句点结尾" };
  return { ok: true, name };
}

export function detectKnownMachineOs(machine: MachineRow | null | undefined, user: UserRow, settings: Settings): "windows" | "posix" | null {
  if (!machine) return null;
  const caps = getCachedDeviceCapabilities(machine.name, null, user, settings) ?? getCachedDeviceCapabilities(machine.collectorTokenHash, null, user, settings);
  const env = caps?.environment && typeof caps.environment === "object" ? (caps.environment as Record<string, unknown>) : null;
  const plat = String(env?.platform ?? "").toLowerCase();
  if (plat === "win32") return "windows";
  if (plat === "darwin" || plat === "linux") return "posix";
  const nameLower = (machine.name || "").toLowerCase();
  if (/\(windows\)/.test(nameLower)) return "windows";
  if (/\((?:darwin|macos|linux)\)/.test(nameLower)) return "posix";
  return null;
}

/** Detect an obvious cross-OS working directory mismatch (e.g. a Windows `C:\...` path sent to a macOS/Linux device). */
export function detectCrossOsCwdError(
  machine: MachineRow | null | undefined,
  user: UserRow,
  settings: Settings,
  rawCwd: string | null | undefined,
): string | null {
  const cwd = (rawCwd ?? "").trim();
  if (!cwd) return null;
  const os = detectKnownMachineOs(machine, user, settings);
  if (!os) return null;
  const isWinPath = /^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\[^\\]+\\[^\\]+/.test(cwd);
  const isPosixPath = /^\/(?:Users|home|var|opt|etc|tmp|root|srv|Volumes|Applications|Library)(?:\/|$)/.test(cwd);
  if (os === "posix" && isWinPath) {
    return `工作目录「${cwd}」是 Windows 路径，但当前执行设备「${machine?.name || "目标设备"}」是 macOS/Linux，无法使用该目录；请点击「工作目录」重新在目标设备上浏览或新建目录。`;
  }
  if (os === "windows" && isPosixPath) {
    return `工作目录「${cwd}」是 macOS/Linux 路径，但当前执行设备「${machine?.name || "目标设备"}」是 Windows，无法使用该目录；请点击「工作目录」重新在目标设备上浏览或新建目录。`;
  }
  return null;
}

function isWindowsMachine(machine: MachineRow, user: UserRow, settings: Settings, hintPath = ""): boolean {
  const known = detectKnownMachineOs(machine, user, settings);
  if (known === "windows") return true;
  if (known === "posix") return false;
  if (/^[A-Za-z]:[\\/]/.test(hintPath.trim())) return true;
  return (machine.name || "").toLowerCase().includes("windows");
}

function supportsNativeFsBrowse(machine: MachineRow, candidates: string[], user: UserRow, settings: Settings): boolean {
  for (const cand of [machine.collectorTokenHash, machine.name, ...candidates]) {
    if (cand && deviceHasFeature(cand, "fs_browse", user, settings)) return true;
  }
  return false;
}

async function rpcDevice(candidates: string[], payload: Record<string, unknown>, timeoutSec: number): Promise<Record<string, unknown>> {
  let lastResp: Record<string, unknown> | null = null;
  for (const cand of candidates) {
    const resp = await wsManager.requestDevice(cand, payload, timeoutSec);
    lastResp = resp;
    if (resp.code !== "offline") return resp;
  }
  return lastResp ?? { ok: false, error: "目标设备当前不在线", code: "offline" };
}

const POSIX_LIST_SCRIPT = [
  'const fs=require("fs"),os=require("os"),p=require("path");',
  'const req=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  "const home=os.homedir();",
  'const roots=[];const seen=new Set();',
  'const addRoot=(label,raw)=>{const r=p.resolve(raw);const k=process.platform==="darwin"?r.toLowerCase():r;if(seen.has(k))return;try{if(fs.statSync(r).isDirectory()){seen.add(k);roots.push({label,path:r});}}catch{}};',
  'addRoot("主目录",home);',
  'for(const [sub,label] of [["dev","dev"],["Desktop/dev","Desktop/dev"],["Projects","Projects"],["Workspace","Workspace"],["Desktop","桌面"],["Documents","文档"],["Downloads","下载"]])addRoot(label,p.join(home,sub));',
  'addRoot("根目录 (/)","/");',
  'let raw=String(req.path||"").trim();',
  'let target=!raw||raw==="~"?home:(raw.startsWith("~/")?p.join(home,raw.slice(2)):raw);',
  "target=p.resolve(target);",
  "try{",
  "const st=fs.statSync(target);",
  'if(!st.isDirectory()){process.stdout.write(JSON.stringify({ok:false,error:"不是目录："+target,home,platform:process.platform,sep:p.sep,roots}));process.exit(0);}',
  "const dirents=fs.readdirSync(target,{withFileTypes:true});",
  "const entries=[];",
  "for(const d of dirents){",
  'if(!req.showHidden&&d.name.startsWith("."))continue;',
  "let isDir=d.isDirectory();const full=p.join(target,d.name);",
  "if(!isDir&&d.isSymbolicLink()){try{isDir=fs.statSync(full).isDirectory();}catch{isDir=false;}}",
  "if(!isDir)continue;",
  'const hasGit=fs.existsSync(p.join(full,".git"));',
  "entries.push(hasGit?{name:d.name,path:full,has_git:true}:{name:d.name,path:full});",
  "}",
  'entries.sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true,sensitivity:"base"}));',
  "const truncated=entries.length>400;",
  "const parent=p.dirname(target)!==target?p.dirname(target):null;",
  "process.stdout.write(JSON.stringify({ok:true,path:target,parent,platform:process.platform,sep:p.sep,home,roots,entries:truncated?entries.slice(0,400):entries,...(truncated?{truncated:true}:{})}));",
  "}catch(e){",
  'process.stdout.write(JSON.stringify({ok:false,error:e&&e.code==="ENOENT"?"目录不存在："+target:String(e&&e.message||e),home,platform:process.platform,sep:p.sep,roots}));',
  "}",
].join("");

const POSIX_MKDIR_SCRIPT = [
  'const fs=require("fs"),os=require("os"),p=require("path");',
  'const req=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  "const home=os.homedir();",
  'let raw=String(req.parent||"").trim();',
  'const parent=p.resolve(!raw||raw==="~"?home:(raw.startsWith("~/")?p.join(home,raw.slice(2)):raw));',
  'const name=String(req.name||"").trim();',
  "try{",
  'if(!fs.statSync(parent).isDirectory()){process.stdout.write(JSON.stringify({ok:false,error:"父路径不是目录："+parent}));process.exit(0);}',
  "const target=p.resolve(p.join(parent,name));",
  "try{const ex=fs.statSync(target);process.stdout.write(JSON.stringify(ex.isDirectory()?{ok:true,path:target,name,parent,created:false}:{ok:false,error:\"已存在同名文件：\"+name}));process.exit(0);}catch{}",
  "fs.mkdirSync(target,{recursive:false});",
  "process.stdout.write(JSON.stringify({ok:true,path:target,name,parent,created:true}));",
  "}catch(e){",
  'process.stdout.write(JSON.stringify({ok:false,error:String(e&&e.message||e)}));',
  "}",
].join("");

function buildWindowsListCmd(payloadB64: string): string {
  return [
    "$OutputEncoding = [System.Text.Encoding]::UTF8;",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
    `$req = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json;`,
    "$homeDir = [Environment]::GetFolderPath('UserProfile');",
    "$roots = New-Object System.Collections.ArrayList;",
    "$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase);",
    "function Add-Root($lbl, $p) { if (-not $p) { return }; try { if (Test-Path -LiteralPath $p -PathType Container) { $fp = [System.IO.Path]::GetFullPath($p); if ($seen.Add($fp)) { [void]$roots.Add(@{ label = $lbl; path = $fp }) } } } catch {} }",
    "Add-Root '主目录' $homeDir;",
    "foreach ($item in @(@('Desktop','桌面'),@('Documents','文档'),@('Downloads','下载'),@('dev','dev'),@('Projects','Projects'))) { Add-Root $item[1] (Join-Path $homeDir $item[0]) }",
    "foreach ($d in [System.IO.DriveInfo]::GetDrives()) { if ($d.IsReady) { Add-Root ($d.Name.TrimEnd('\\')) $d.Name } }",
    "$raw = [string]$req.path;",
    "if ([string]::IsNullOrWhiteSpace($raw) -or $raw.Trim() -eq '~') { $target = $homeDir } elseif ($raw.Trim().StartsWith('~/') -or $raw.Trim().StartsWith('~\\')) { $target = Join-Path $homeDir ($raw.Trim().Substring(2)) } else { $target = $raw.Trim() };",
    "try { $target = [System.IO.Path]::GetFullPath($target) } catch {};",
    "if (-not (Test-Path -LiteralPath $target -PathType Container)) { @{ ok = $false; error = ('目录不存在：' + $target); home = $homeDir; platform = 'win32'; sep = '\\'; roots = $roots } | ConvertTo-Json -Depth 4 -Compress; exit 0 }",
    "$entries = New-Object System.Collections.ArrayList;",
    "try {",
    "  $dirs = Get-ChildItem -LiteralPath $target -Directory -Force:([bool]$req.showHidden) -ErrorAction Stop | Sort-Object Name;",
    "  foreach ($d in $dirs) {",
    "    if (-not $req.showHidden -and $d.Name.StartsWith('.')) { continue }",
    "    $hasGit = Test-Path -LiteralPath (Join-Path $d.FullName '.git');",
    "    $obj = @{ name = $d.Name; path = $d.FullName };",
    "    if ($hasGit) { $obj.has_git = $true }",
    "    [void]$entries.Add($obj);",
    "    if ($entries.Count -ge 400) { break }",
    "  }",
    "} catch { @{ ok = $false; error = $_.Exception.Message; home = $homeDir; platform = 'win32'; sep = '\\'; roots = $roots } | ConvertTo-Json -Depth 4 -Compress; exit 0 }",
    "$parentObj = [System.IO.Directory]::GetParent($target);",
    "$parentPath = if ($parentObj) { $parentObj.FullName } else { $null };",
    "@{ ok = $true; path = $target; parent = $parentPath; platform = 'win32'; sep = '\\'; home = $homeDir; roots = $roots; entries = $entries } | ConvertTo-Json -Depth 4 -Compress",
  ].join(" ");
}

function buildWindowsMkdirCmd(payloadB64: string): string {
  return [
    "$OutputEncoding = [System.Text.Encoding]::UTF8;",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
    `$req = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json;`,
    "$homeDir = [Environment]::GetFolderPath('UserProfile');",
    "$raw = [string]$req.parent;",
    "if ([string]::IsNullOrWhiteSpace($raw) -or $raw.Trim() -eq '~') { $parent = $homeDir } elseif ($raw.Trim().StartsWith('~/') -or $raw.Trim().StartsWith('~\\')) { $parent = Join-Path $homeDir ($raw.Trim().Substring(2)) } else { $parent = $raw.Trim() };",
    "try { $parent = [System.IO.Path]::GetFullPath($parent) } catch {};",
    "if (-not (Test-Path -LiteralPath $parent -PathType Container)) { @{ ok = $false; error = ('父目录不存在：' + $parent) } | ConvertTo-Json -Compress; exit 0 }",
    "$name = ([string]$req.name).Trim();",
    "$target = [System.IO.Path]::GetFullPath((Join-Path $parent $name));",
    "if (Test-Path -LiteralPath $target) { if (Test-Path -LiteralPath $target -PathType Container) { @{ ok = $true; path = $target; name = $name; parent = $parent; created = $false } | ConvertTo-Json -Compress } else { @{ ok = $false; error = ('已存在同名文件：' + $name) } | ConvertTo-Json -Compress }; exit 0 }",
    "try { [void][System.IO.Directory]::CreateDirectory($target); @{ ok = $true; path = $target; name = $name; parent = $parent; created = $true } | ConvertTo-Json -Compress } catch { @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress }",
  ].join(" ");
}

function parseJsonLine(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    return obj && typeof obj === "object" ? (obj as Record<string, unknown>) : null;
  } catch {
    const start = trimmed.lastIndexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const obj = JSON.parse(trimmed.slice(start, end + 1));
        return obj && typeof obj === "object" ? (obj as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeListPayload(raw: Record<string, unknown>, fallbackPlatform: string): RemoteDirListResponse {
  const rootsRaw = Array.isArray(raw.roots) ? raw.roots : raw.roots && typeof raw.roots === "object" ? [raw.roots] : [];
  const entriesRaw = Array.isArray(raw.entries) ? raw.entries : raw.entries && typeof raw.entries === "object" ? [raw.entries] : [];
  const roots: RemoteDirRoot[] = [];
  for (const r of rootsRaw) {
    if (r && typeof r === "object" && typeof (r as Record<string, unknown>).path === "string") {
      const rec = r as Record<string, unknown>;
      roots.push({ label: String(rec.label || rec.path), path: String(rec.path) });
    }
  }
  const entries: RemoteDirEntry[] = [];
  for (const e of entriesRaw) {
    if (e && typeof e === "object" && typeof (e as Record<string, unknown>).path === "string") {
      const rec = e as Record<string, unknown>;
      entries.push({
        name: String(rec.name || rec.path),
        path: String(rec.path),
        ...(rec.has_git ? { has_git: true } : {}),
      });
    }
  }
  const platform = String(raw.platform || fallbackPlatform);
  return {
    ok: Boolean(raw.ok),
    path: String(raw.path || ""),
    parent: typeof raw.parent === "string" && raw.parent ? raw.parent : null,
    platform,
    sep: typeof raw.sep === "string" && raw.sep ? raw.sep : platform === "win32" ? "\\" : "/",
    home: String(raw.home || ""),
    roots,
    entries,
    ...(raw.truncated ? { truncated: true } : {}),
    ...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
  };
}

export async function listRemoteDirectories(
  deps: Deps,
  user: UserRow,
  machine: MachineRow,
  candidates: string[],
  opts: { path?: string; showHidden?: boolean },
): Promise<RemoteDirListResponse> {
  const requestedPath = (opts.path ?? "").trim();
  const showHidden = Boolean(opts.showHidden);
  const windows = isWindowsMachine(machine, user, deps.settings, requestedPath);

  if (supportsNativeFsBrowse(machine, candidates, user, deps.settings)) {
    const resp = await rpcDevice(
      candidates,
      { type: "fs_list_dir_req", path: requestedPath, show_hidden: showHidden },
      15,
    );
    if (resp.code === "offline") throw new HttpError(503, "目标设备当前不在线");
    if (resp.code === "timeout") throw new HttpError(504, "读取远程目录超时");
    return normalizeListPayload(resp, windows ? "win32" : "posix");
  }

  const payloadB64 = Buffer.from(JSON.stringify({ path: requestedPath, showHidden }), "utf8").toString("base64");
  const cmd = windows ? buildWindowsListCmd(payloadB64) : `node -e '${POSIX_LIST_SCRIPT}' ${payloadB64}`;
  const [code, out, err, transport] = await runEphemeralShell(candidates, "", cmd, 15);
  if (transport === "offline") throw new HttpError(503, "目标设备当前不在线");
  if (transport === "timeout") throw new HttpError(504, "读取远程目录超时");
  const parsed = parseJsonLine(out);
  if (!parsed) {
    throw new HttpError(502, (err || out).trim().slice(0, 300) || `读取远程目录失败（退出码 ${code}）`);
  }
  return normalizeListPayload(parsed, windows ? "win32" : "posix");
}

export async function createRemoteDirectory(
  deps: Deps,
  user: UserRow,
  machine: MachineRow,
  candidates: string[],
  opts: { parent: string; name: string },
): Promise<RemoteDirCreateResponse> {
  const check = validateRemoteDirName(opts.name);
  if (!check.ok) throw new HttpError(400, check.error);
  const parent = opts.parent.trim();
  const windows = isWindowsMachine(machine, user, deps.settings, parent);

  if (supportsNativeFsBrowse(machine, candidates, user, deps.settings)) {
    const resp = await rpcDevice(candidates, { type: "fs_mkdir_req", parent, name: check.name }, 15);
    if (resp.code === "offline") throw new HttpError(503, "目标设备当前不在线");
    if (resp.code === "timeout") throw new HttpError(504, "创建远程目录超时");
    if (!resp.ok) throw new HttpError(400, String(resp.error || "创建目录失败"));
    return {
      ok: true,
      path: String(resp.path || ""),
      name: String(resp.name || check.name),
      parent: String(resp.parent || parent),
      created: resp.created !== false,
    };
  }

  const payloadB64 = Buffer.from(JSON.stringify({ parent, name: check.name }), "utf8").toString("base64");
  const cmd = windows ? buildWindowsMkdirCmd(payloadB64) : `node -e '${POSIX_MKDIR_SCRIPT}' ${payloadB64}`;
  const [code, out, err, transport] = await runEphemeralShell(candidates, "", cmd, 15);
  if (transport === "offline") throw new HttpError(503, "目标设备当前不在线");
  if (transport === "timeout") throw new HttpError(504, "创建远程目录超时");
  const parsed = parseJsonLine(out);
  if (!parsed) {
    throw new HttpError(502, (err || out).trim().slice(0, 300) || `创建远程目录失败（退出码 ${code}）`);
  }
  if (!parsed.ok) throw new HttpError(400, String(parsed.error || "创建目录失败"));
  return {
    ok: true,
    path: String(parsed.path || ""),
    name: String(parsed.name || check.name),
    parent: String(parsed.parent || parent),
    created: parsed.created !== false,
  };
}
