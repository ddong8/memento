// Compiles the platform-native GPU capture & hardware encoder binary (memento-capture)
// into apps/desktop/dist-native/ for electron-builder extraResources.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distNative = join(root, "dist-native");
const strict = process.argv.includes("--strict") || process.env.MEMENTO_NATIVE_STRICT === "1";

function ensurePlaceholder(reason) {
  mkdirSync(distNative, { recursive: true });
  writeFileSync(join(distNative, ".keep"), `${reason}\n`, "utf8");
}

function failOrWarn(message) {
  if (strict) {
    console.error(`[build-native-capture] ERROR: ${message}`);
    process.exit(1);
  }
  console.warn(`[build-native-capture] WARN: ${message} (continuing in non-strict mode)`);
  ensurePlaceholder(message);
  process.exit(0);
}

function verifyProbe(binaryPath) {
  const res = spawnSync(binaryPath, ["--probe"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (res.status !== 0) {
    failOrWarn(`${binaryPath} --probe exited with status ${res.status}: ${res.stderr || res.stdout}`);
  }
  const line = (res.stdout || "").trim().split(/\r?\n/).pop() || "";
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    failOrWarn(`${binaryPath} --probe returned non-JSON stdout: ${line}`);
  }
  if (!parsed || parsed.ok !== true) {
    failOrWarn(`${binaryPath} --probe reported ok != true: ${line}`);
  }
  console.log(`[build-native-capture] probe OK: ${line}`);
}

function buildMacOS() {
  const srcSwift = join(root, "native/capture/macos/main.swift");
  const outBin = join(distNative, "memento-capture");
  if (!existsSync(srcSwift)) {
    failOrWarn(`macOS source missing: ${srcSwift}`);
  }

  const probeCompiler = spawnSync("swiftc", ["--version"], { encoding: "utf8" });
  if (probeCompiler.status !== 0) {
    failOrWarn("swiftc not found; install Xcode Command Line Tools to build macOS native capture");
  }

  rmSync(distNative, { recursive: true, force: true });
  mkdirSync(distNative, { recursive: true });

  const arch = process.env.MEMENTO_NATIVE_ARCH || process.arch;
  const swiftArch = arch === "x64" ? "x86_64" : arch;
  const target = `${swiftArch}-apple-macos13.0`;

  console.log(`[build-native-capture] compiling macOS native capture (${target})...`);
  const args = [
    "-O",
    "-parse-as-library",
    "-target",
    target,
    "-framework",
    "Foundation",
    "-framework",
    "CoreGraphics",
    "-framework",
    "CoreMedia",
    "-framework",
    "CoreVideo",
    "-framework",
    "VideoToolbox",
    "-framework",
    "ScreenCaptureKit",
    srcSwift,
    "-o",
    outBin,
  ];
  const compile = spawnSync("swiftc", args, { stdio: "inherit" });
  if (compile.status !== 0) {
    failOrWarn(`swiftc failed with exit code ${compile.status}`);
  }

  chmodSync(outBin, 0o755);

  const sign = spawnSync("codesign", ["--force", "--sign", "-", outBin], { stdio: "inherit" });
  if (sign.status !== 0) {
    failOrWarn(`codesign ad-hoc signing failed with exit code ${sign.status}`);
  }

  verifyProbe(outBin);
  console.log(`[build-native-capture] built ${outBin}`);

  // Also compile the native Swift CoreGraphics input injector (<0.05ms per event, zero JXA overhead)
  const srcInputSwift = join(root, "native/input/macos/main.swift");
  const outInputBin = join(distNative, "memento-input");
  if (existsSync(srcInputSwift)) {
    console.log(`[build-native-capture] compiling macOS native input (${target})...`);
    const inputArgs = [
      "-O",
      "-parse-as-library",
      "-target",
      target,
      "-framework",
      "Foundation",
      "-framework",
      "CoreGraphics",
      "-framework",
      "AppKit",
      srcInputSwift,
      "-o",
      outInputBin,
    ];
    const inputCompile = spawnSync("swiftc", inputArgs, { stdio: "inherit" });
    if (inputCompile.status !== 0) {
      failOrWarn(`swiftc (memento-input) failed with exit code ${inputCompile.status}`);
    }
    chmodSync(outInputBin, 0o755);
    const inputSign = spawnSync("codesign", ["--force", "--sign", "-", outInputBin], { stdio: "inherit" });
    if (inputSign.status !== 0) {
      failOrWarn(`codesign ad-hoc signing (memento-input) failed with exit code ${inputSign.status}`);
    }
    verifyProbe(outInputBin);
    console.log(`[build-native-capture] built ${outInputBin}`);
  }
}

function findVsDevBatch() {
  const vswhereCandidates = [
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe"),
    join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft Visual Studio", "Installer", "vswhere.exe"),
  ];
  const vswhere = vswhereCandidates.find((p) => existsSync(p));
  if (!vswhere) return null;

  let vsPath = "";
  try {
    vsPath = execFileSync(
      vswhere,
      [
        "-latest",
        "-products",
        "*",
        "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property",
        "installationPath",
      ],
      { encoding: "utf8", windowsHide: true }
    ).trim();
  } catch {
    return null;
  }
  if (!vsPath) return null;

  const vcVarsName = process.arch === "arm64" ? "vcvarsarm64.bat" : "vcvars64.bat";
  const vcVarsPath = join(vsPath, "VC", "Auxiliary", "Build", vcVarsName);
  return existsSync(vcVarsPath) ? vcVarsPath : null;
}

function buildWindows() {
  const srcCpp = join(root, "native/capture/windows/main.cpp");
  const outBin = join(distNative, "memento-capture.exe");
  if (!existsSync(srcCpp)) {
    failOrWarn(`Windows source missing: ${srcCpp}`);
  }

  const libs = [
    "d3d11.lib",
    "d3dcompiler.lib",
    "dxgi.lib",
    "mfplat.lib",
    "mfuuid.lib",
    "mf.lib",
    "mfreadwrite.lib",
    "strmiids.lib",
    "ole32.lib",
    "user32.lib",
    "gdi32.lib",
  ];

  const hasClInPath = spawnSync("where.exe", ["cl.exe"], { encoding: "utf8", windowsHide: true }).status === 0;
  const vcVarsPath = hasClInPath ? null : findVsDevBatch();
  if (!hasClInPath && !vcVarsPath) {
    failOrWarn("cl.exe not found in PATH and Visual Studio C++ Build Tools not located via vswhere.exe");
  }

  rmSync(distNative, { recursive: true, force: true });
  mkdirSync(distNative, { recursive: true });

  const objPath = join(tmpdir(), `memento-capture-${process.pid}.obj`);
  const clArgs = [
    "/nologo",
    "/O2",
    "/EHsc",
    "/std:c++17",
    `/Fo:${objPath}`,
    `/Fe:${outBin}`,
    srcCpp,
    "/link",
    ...libs,
  ];

  console.log("[build-native-capture] compiling Windows native capture (MSVC C++17)...");
  let result;
  if (hasClInPath) {
    result = spawnSync("cl.exe", clArgs, { stdio: "inherit", windowsHide: true });
  } else {
    // Use a temporary .cmd wrapper to avoid cmd.exe nested-quote escaping pitfalls
    const tmpCmd = join(tmpdir(), `memento-build-capture-${process.pid}.cmd`);
    const quotedArgs = clArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
    const scriptContent = [
      "@echo off",
      `call "${vcVarsPath}"`,
      "if errorlevel 1 exit /b %errorlevel%",
      `cl.exe ${quotedArgs}`,
      "exit /b %errorlevel%",
      "",
    ].join("\r\n");
    writeFileSync(tmpCmd, scriptContent, "utf8");
    try {
      result = spawnSync("cmd.exe", ["/d", "/c", tmpCmd], { stdio: "inherit", windowsHide: true });
    } finally {
      rmSync(tmpCmd, { force: true });
    }
  }
  rmSync(objPath, { force: true });

  if (!result || result.status !== 0 || !existsSync(outBin)) {
    failOrWarn(`MSVC cl.exe failed with exit code ${result?.status ?? "unknown"}`);
  }

  verifyProbe(outBin);
  console.log(`[build-native-capture] built ${outBin}`);

  // Also compile the native C++ Win32 SendInput worker (<5ms startup, <0.02ms/event, zero PowerShell JIT)
  const srcInputCpp = join(root, "native/input/windows/main.cpp");
  const outInputBin = join(distNative, "memento-input.exe");
  if (existsSync(srcInputCpp)) {
    const inputObjPath = join(tmpdir(), `memento-input-${process.pid}.obj`);
    const inputClArgs = [
      "/nologo",
      "/O2",
      "/EHsc",
      "/std:c++17",
      `/Fo:${inputObjPath}`,
      `/Fe:${outInputBin}`,
      srcInputCpp,
      "/link",
      "user32.lib",
    ];
    console.log("[build-native-capture] compiling Windows native input (MSVC C++17)...");
    let inputResult;
    if (hasClInPath) {
      inputResult = spawnSync("cl.exe", inputClArgs, { stdio: "inherit", windowsHide: true });
    } else {
      const tmpInputCmd = join(tmpdir(), `memento-build-input-${process.pid}.cmd`);
      const quotedInputArgs = inputClArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
      const inputScriptContent = [
        "@echo off",
        `call "${vcVarsPath}"`,
        "if errorlevel 1 exit /b %errorlevel%",
        `cl.exe ${quotedInputArgs}`,
        "exit /b %errorlevel%",
        "",
      ].join("\r\n");
      writeFileSync(tmpInputCmd, inputScriptContent, "utf8");
      try {
        inputResult = spawnSync("cmd.exe", ["/d", "/c", tmpInputCmd], { stdio: "inherit", windowsHide: true });
      } finally {
        rmSync(tmpInputCmd, { force: true });
      }
    }
    rmSync(inputObjPath, { force: true });

    if (!inputResult || inputResult.status !== 0 || !existsSync(outInputBin)) {
      failOrWarn(`MSVC cl.exe (memento-input.exe) failed with exit code ${inputResult?.status ?? "unknown"}`);
    }
    verifyProbe(outInputBin);
    console.log(`[build-native-capture] built ${outInputBin}`);
  }
}

function buildLinux() {
  rmSync(distNative, { recursive: true, force: true });
  ensurePlaceholder("Linux remote desktop uses runtime capture detection; no bundled native capture binary required.");
  console.log(`[build-native-capture] linux: ensured ${distNative} directory exists`);
}

if (process.platform === "darwin") {
  buildMacOS();
} else if (process.platform === "win32") {
  buildWindows();
} else {
  buildLinux();
}
