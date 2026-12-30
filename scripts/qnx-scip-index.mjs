#!/usr/bin/env node
/**
 * QNX / 交叉编译 C/C++ compile_commands.json 自动适配 + scip-clang 索引 + 上传一体化工具
 * （纯 Node.js 原生标准库，零第三方依赖，拷贝单文件即可在任意 Node 18+ Linux 构建机运行）
 *
 * 使用示例：
 *   # 第一步：先抽样 10 个文件，10 秒内快速验证 aarch64-nto-qnx 兼容性
 *   node scripts/qnx-scip-index.mjs \
 *     --compdb build/compile_commands.json \
 *     --scip-clang ./scip-clang-x86_64-linux \
 *     --sample 10
 *
 *   # 第二步：全量生成并一键上传至 multi-repo-code-mcp 服务端
 *   node scripts/qnx-scip-index.mjs \
 *     --compdb build/compile_commands.json \
 *     --scip-clang ./scip-clang-x86_64-linux \
 *     --mcp-url http://10.0.0.10:8071 \
 *     --repo team/qnx-engine \
 *     --branch main \
 *     --token "$CODE_MCP_ADMIN_TOKEN"
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const CPP_EXTS = new Set([".cc", ".cpp", ".cxx", ".c++", ".hh", ".hpp", ".hxx", ".mm"]);

const DROP_EXACT_FLAGS = new Set([
  "-Werror",
  "-lang-c++",
  "-lang-c",
  "-fconserve-stack",
  "-fvar-tracking-assignments",
  "-fno-var-tracking-assignments",
  "-fmerge-constants",
  "-fipa-sra",
  "-fno-ipa-sra",
  "-fno-tree-loop-distribute-patterns",
  "-mno-outline-atomics",
  "-moutline-atomics",
  "-fext-numeric-literals",
  "-Wno-psabi",
  "-Wlogical-op",
  "-Wduplicated-cond",
  "-Wduplicated-branches",
  "-Wrestrict",
  "-Wno-format-truncation",
  "-Wno-stringop-truncation",
  "-Wno-stringop-overflow",
  "-Wno-class-memaccess",
]);

const DROP_PREFIX_FLAGS = [
  "-V", // QNX qcc target selector e.g. -Vgcc_ntoaarch64le
  "-Y", // QNX qcc C++ stdlib selector e.g. -Y_gpp / -Y_cxx
  "-Werror=",
  "-ftrack-macro-expansion",
  "-fdiagnostics-color",
  "-fdiagnostics-show-option",
  "-fno-tree-",
  "-ftree-",
  "-fipa-",
  "-falign-",
  "-mfix-cortex-",
  "-Wl,",
  "--param=",
];

const DROP_WITH_VALUE_FLAGS = new Set(["-V", "-Y", "-B", "-specs"]);

const MACRO_ALLOW_PREFIXES = [
  "__QNX",
  "_QNX",
  "__NTO",
  "_NTO_",
  "__ANDROID",
  "ANDROID",
  "__linux__",
  "__gnu_linux__",
  "__LITTLEENDIAN__",
  "__BIGENDIAN__",
  "__aarch64__",
  "__AARCH64",
  "__arm__",
  "__ARM_ARCH",
  "__ARM_NEON",
  "__unix",
  "__ELF__",
];

/**
 * Mandatory Clang-side compatibility macros for QNX 7.x / 8.x system headers.
 * GCC (`q++` / `ntoaarch64-g++`) does not need or emit these via `-dM`, so they must be injected:
 * - QNX_LIBM_BUILTINS=1: avoids libc++ ::isinf branch compile failure
 * - _LIBCPP_HAS_THREAD_API_PTHREAD=1: avoids libc++ "No thread API" error
 * - __bvap=0 / __bvap_len=0: QNX sys/compiler_gnu.h only defines __bvap when __GNUC__ > 4 (Clang spoofs 4.2)
 * - __NTO_FORTIFY_LEVEL=0: disables GCC-specific fortify wrapper headers
 */
const QNX_CLANG_COMPAT_MACROS = [
  "-DQNX_LIBM_BUILTINS=1",
  "-D_LIBCPP_HAS_THREAD_API_PTHREAD=1",
  "-D__bvap=0",
  "-D__bvap_len=0",
  "-D__NTO_FORTIFY_LEVEL=0",
];

function splitShellCommand(cmd) {
  const out = [];
  let cur = "";
  let quote = null;
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function parseEntryArgs(entry) {
  if (Array.isArray(entry.arguments) && entry.arguments.length > 0) {
    return entry.arguments.map(String);
  }
  if (typeof entry.command === "string" && entry.command.trim()) {
    return splitShellCommand(entry.command);
  }
  return [];
}

function isCppEntry(compiler, filePath, args) {
  const ext = path.extname(filePath).toLowerCase();
  if (CPP_EXTS.has(ext)) return true;
  const base = path.posix.basename(compiler.replace(/\\/g, "/")).toLowerCase();
  if (["g++", "q++", "clang++", "c++"].some((t) => base.includes(t))) return true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-lang-c++" || a === "-xc++" || a.startsWith("-Y_gpp") || a.startsWith("-Y_cxx")) {
      return true;
    }
    if (a === "-x" && i + 1 < args.length && args[i + 1].includes("c++")) {
      return true;
    }
  }
  return false;
}

function detectCrossPlatform(compiler, args) {
  const compilerName = path.posix.basename(compiler.replace(/\\/g, "/")).toLowerCase();
  const hints = [compilerName, ...args.map((a) => a.toLowerCase())].join(" ");
  if (["qcc", "q++", "nto", "qnx"].some((k) => hints.includes(k))) return "qnx";
  if (hints.includes("android") || hints.includes("ndk")) return "android";
  if (
    ["aarch64-linux", "arm-linux", "poky-linux", "oe-linux", "tbox"].some((k) => hints.includes(k))
  ) {
    return "tbox";
  }
  if (process.env.QNX_TARGET) return "qnx";
  return "default";
}

function isCrossCompiler(compiler, args) {
  return detectCrossPlatform(compiler, args) !== "default";
}

function inferCrossTargetTriple(compiler, args, sysroot, explicitTarget) {
  if (explicitTarget) return explicitTarget;
  const platform = detectCrossPlatform(compiler, args);
  const compilerName = path.posix.basename(compiler.replace(/\\/g, "/")).toLowerCase();
  const targetHints = [compilerName, ...args.map((a) => a.toLowerCase())].join(" ");
  const joined = [compiler, ...args, sysroot || "", process.env.QNX_TARGET || ""].join(" ").toLowerCase();

  if (platform === "qnx") {
    let arch = "aarch64";
    if (targetHints.includes("aarch64") || targetHints.includes("ntoaarch64")) arch = "aarch64";
    else if (
      targetHints.includes("ntox86_64") ||
      targetHints.includes("x86_64-unknown-nto") ||
      targetHints.includes("x86_64-pc-nto")
    ) {
      arch = "x86_64";
    } else if (
      targetHints.includes("armle") ||
      targetHints.includes("armv7") ||
      targetHints.includes("ntoarm")
    ) {
      arch = "armv7";
    }

    let version = "7.1.0";
    if (joined.includes("qnx800") || joined.includes("qnx8.0") || joined.includes("8.0.0")) version = "8.0.0";
    else if (joined.includes("qnx700") || joined.includes("qnx7.0") || joined.includes("7.0.0")) version = "7.0.0";
    // Clang requires `<arch>-unknown-nto-<version>` (NOT `-nto-qnx<version>`, which fails with "version is invalid")
    return `${arch}-unknown-nto-${version}`;
  }

  if (platform === "android") {
    const m = /((?:aarch64|armv7a|x86_64|i686)-linux-android[a-z]*\d*)/.exec(targetHints);
    return m ? m[1] : "aarch64-linux-android30";
  }

  if (platform === "tbox") {
    if (targetHints.includes("arm-linux-gnueabihf") || targetHints.includes("armv7")) {
      return "armv7-unknown-linux-gnueabihf";
    }
    return "aarch64-unknown-linux-gnu";
  }

  return undefined;
}

function extractDriverProbeFlags(args) {
  const probeFlags = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if ((a === "-V" || a === "-Y" || a === "--sysroot") && i + 1 < args.length) {
      probeFlags.push(a, args[i + 1]);
      i += 1;
      continue;
    }
    if (a.startsWith("-V") || a.startsWith("-Y") || a.startsWith("--sysroot=") || a.startsWith("-std=")) {
      probeFlags.push(a);
    }
  }
  return probeFlags;
}

function resolveExecutable(cmd) {
  if (!cmd) return undefined;
  if (cmd.includes("/") || cmd.includes("\\")) {
    return fs.existsSync(cmd) ? cmd : undefined;
  }
  const pathVar = process.env.PATH || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return undefined;
}

function probeCompilerDriver(compiler, isCpp, probeFlags, cwd) {
  const resolved = resolveExecutable(compiler);
  if (!resolved) return { includes: [], macros: [] };

  const lang = isCpp ? "c++" : "c";
  const nullDev = process.platform === "win32" ? "NUL" : "/dev/null";
  const workDir = cwd && fs.existsSync(cwd) ? cwd : undefined;
  const includes = [];
  const macros = [];

  // 1. Extract real -isystem search dirs
  try {
    const res = spawnSync(resolved, [...probeFlags, "-E", "-x", lang, "-v", nullDev], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 15_000,
    });
    let inBlock = false;
    for (const rawLine of (res.stderr || "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("#include <...> search starts here:")) {
        inBlock = true;
        continue;
      }
      if (line.startsWith("End of search list.")) {
        break;
      }
      if (inBlock && line) {
        if (line.endsWith("include-fixed")) continue;
        const norm = path.normalize(line);
        if (fs.existsSync(norm) && fs.statSync(norm).isDirectory() && !includes.includes(norm)) {
          includes.push(norm);
        }
      }
    }
  } catch {
    // ignore probe failure
  }

  // 2. Extract allow-listed QNX/target macros
  try {
    const res = spawnSync(resolved, [...probeFlags, "-dM", "-E", "-x", lang, nullDev], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 15_000,
    });
    for (const rawLine of (res.stdout || "").split(/\r?\n/)) {
      const m = /^#define\s+([A-Za-z_]\w*)(?:\s+(.*))?$/.exec(rawLine.trim());
      if (!m) continue;
      const name = m[1];
      const val = (m[2] || "").trim();
      if (MACRO_ALLOW_PREFIXES.some((p) => name.startsWith(p))) {
        macros.push(val ? `-D${name}=${val}` : `-D${name}`);
      }
    }
  } catch {
    // ignore probe failure
  }

  return { includes, macros };
}

function isPosixStylePath(p) {
  return Boolean(p && p.startsWith("/") && !p.startsWith("//"));
}

function rebaseRelativePath(rawPath, fromDir, toDir) {
  if (!rawPath) return rawPath;
  const usePosix = isPosixStylePath(fromDir) && isPosixStylePath(toDir);
  const p = usePosix ? path.posix : path;
  if (p.isAbsolute(rawPath)) return rawPath;
  const abs = p.resolve(fromDir, rawPath);
  const rel = p.relative(toDir, abs);
  return rel || ".";
}

function normalizePathToProjectRoot(rawFile, origDirectory, projectRoot) {
  if (!projectRoot || !rawFile) {
    return { directory: origDirectory, file: rawFile, rebased: false };
  }
  const usePosix = isPosixStylePath(projectRoot) && isPosixStylePath(origDirectory);
  const p = usePosix ? path.posix : path;
  const normRoot = p.normalize(projectRoot);
  const absFile = p.isAbsolute(rawFile) ? p.normalize(rawFile) : p.resolve(origDirectory, rawFile);
  const relFile = p.relative(normRoot, absFile);
  if (!relFile || relFile.startsWith("..") || p.isAbsolute(relFile)) {
    return { directory: origDirectory, file: rawFile, rebased: false };
  }
  return {
    directory: normRoot,
    file: relFile.replace(/\\/g, "/"),
    absFile,
    rebased: normRoot !== p.normalize(origDirectory),
  };
}

const PATH_VALUE_FLAGS = new Set(["-I", "-isystem", "-iquote", "-include", "-imacros", "-F", "-o"]);
const PATH_ATTACHED_PREFIXES = ["-I", "-isystem", "-iquote", "-F"];

export function convertCompileCommands(rawEntries, options = {}) {
  const {
    explicitTarget,
    explicitSysroot,
    projectRoot,
    normalizePaths = true,
    onlyInProjectRoot = false,
    extraArgs = [],
    enableProbe = true,
    sampleLimit,
  } = options;

  const probeCache = new Map();
  const converted = [];
  let crossEntriesDetected = 0;
  let probedDrivers = 0;
  let normalizedPathCount = 0;
  let filteredOutCount = 0;
  const detectedPlatforms = new Set();

  for (const entry of rawEntries) {
    if (sampleLimit && sampleLimit > 0 && converted.length >= sampleLimit) break;
    const args = parseEntryArgs(entry);
    if (args.length === 0) continue;

    const origDirectory = String(entry.directory || process.cwd());
    const origFile = String(entry.file || "");
    const origCompiler = args[0];
    const isCpp = isCppEntry(origCompiler, origFile, args);
    const platform = detectCrossPlatform(origCompiler, args);
    const isCross = isCrossCompiler(origCompiler, args);

    const norm = normalizePaths || onlyInProjectRoot
      ? normalizePathToProjectRoot(origFile, origDirectory, projectRoot)
      : { directory: origDirectory, file: origFile, absFile: undefined, rebased: false };
    if (onlyInProjectRoot && projectRoot && !norm.absFile) {
      filteredOutCount += 1;
      continue;
    }
    if (isCross) {
      crossEntriesDetected += 1;
      detectedPlatforms.add(platform);
    }
    const directory = normalizePaths ? norm.directory : origDirectory;
    const filePath = normalizePaths ? norm.file : origFile;
    if (normalizePaths && (norm.rebased || filePath !== origFile)) {
      normalizedPathCount += 1;
    }

    const sysroot =
      explicitSysroot || (platform === "qnx" ? process.env.QNX_TARGET : undefined) || undefined;

    let probedIncludes = [];
    let probedMacros = [];
    if (enableProbe && isCross) {
      const pflags = extractDriverProbeFlags(args);
      const key = JSON.stringify([origCompiler, isCpp, pflags]);
      if (!probeCache.has(key)) {
        const res = probeCompilerDriver(origCompiler, isCpp, pflags, origDirectory);
        probeCache.set(key, res);
        if (res.includes.length > 0 || res.macros.length > 0) probedDrivers += 1;
      }
      const cached = probeCache.get(key);
      probedIncludes = cached.includes;
      probedMacros = cached.macros;
    }

    let targetTriple = inferCrossTargetTriple(origCompiler, args, sysroot, explicitTarget);
    if (!explicitTarget && platform === "qnx" && targetTriple && probedMacros.length > 0) {
      const ntoVer = probedMacros.find((m) => m.startsWith("-D_NTO_VERSION="));
      if (ntoVer) {
        const code = ntoVer.split("=")[1];
        if (code === "800") targetTriple = targetTriple.replace(/-nto-[0-9.]+$/, "-nto-8.0.0");
        else if (code === "710") targetTriple = targetTriple.replace(/-nto-[0-9.]+$/, "-nto-7.1.0");
        else if (code === "700") targetTriple = targetTriple.replace(/-nto-[0-9.]+$/, "-nto-7.0.0");
      }
    }

    const newArgs = [isCpp ? "clang++" : "clang"];
    if (targetTriple) newArgs.push(`--target=${targetTriple}`);
    if (sysroot) newArgs.push(`--sysroot=${sysroot}`);

    if (isCross) {
      if (probedMacros.length > 0) {
        newArgs.push(...probedMacros);
      } else if (platform === "qnx") {
        newArgs.push("-D__QNX__", "-D__QNXNTO__", "-D__LITTLEENDIAN__", "-D__aarch64__", "-D__AARCH64EL__");
      } else if (platform === "android") {
        newArgs.push("-D__ANDROID__", "-D__aarch64__");
      } else if (platform === "tbox") {
        newArgs.push("-D__linux__", "-D__aarch64__");
      }

      // Always inject Clang-side QNX compatibility macros (GCC never emits them via -dM)
      if (platform === "qnx") {
        newArgs.push(...QNX_CLANG_COMPAT_MACROS);
      }

      if (probedIncludes.length > 0) {
        for (const inc of probedIncludes) newArgs.push("-isystem", inc);
      } else if (sysroot && platform === "qnx") {
        const joinFn = sysroot.startsWith("/") ? path.posix.join : path.join;
        const candidates = [joinFn(sysroot, "usr", "include")];
        if (isCpp) candidates.unshift(joinFn(sysroot, "usr", "include", "c++", "v1"));
        for (const cand of candidates) {
          if (!fs.existsSync(sysroot) || fs.existsSync(cand)) {
            newArgs.push("-isystem", cand);
          }
        }
      }
    }

    let hasTarget = Boolean(targetTriple);
    let hasSysroot = Boolean(sysroot);
    const usePosix = isPosixStylePath(origDirectory) && isPosixStylePath(directory);
    const pathMod = usePosix ? path.posix : path;

    for (let i = 1; i < args.length; i++) {
      const tok = args[i];

      // Unwrap QNX -Wc,<a,b> and -Wp,<a,b>
      if (tok.startsWith("-Wc,") || tok.startsWith("-Wp,")) {
        for (const sub of tok.slice(4).split(",").filter(Boolean)) {
          if (DROP_EXACT_FLAGS.has(sub) || DROP_PREFIX_FLAGS.some((p) => sub.startsWith(p))) continue;
          newArgs.push(sub);
        }
        continue;
      }

      if (DROP_WITH_VALUE_FLAGS.has(tok)) {
        i += 1;
        continue;
      }

      if (DROP_EXACT_FLAGS.has(tok) || DROP_PREFIX_FLAGS.some((p) => tok.startsWith(p))) {
        continue;
      }

      if (tok === "--sysroot" && i + 1 < args.length) {
        if (!hasSysroot) {
          newArgs.push(tok, args[i + 1]);
          hasSysroot = true;
        }
        i += 1;
        continue;
      }
      if (tok.startsWith("--sysroot=")) {
        if (!hasSysroot) {
          newArgs.push(tok);
          hasSysroot = true;
        }
        continue;
      }

      if ((tok === "-target" || tok === "--target") && i + 1 < args.length) {
        if (!hasTarget) {
          newArgs.push(`--target=${args[i + 1]}`);
          hasTarget = true;
        }
        i += 1;
        continue;
      }
      if (tok.startsWith("--target=")) {
        if (!hasTarget) {
          newArgs.push(tok);
          hasTarget = true;
        }
        continue;
      }

      // Drop accidental linker flags
      if (tok.startsWith("-l") && tok.length > 2 && !tok.startsWith("-lang")) {
        continue;
      }

      // Rebase separate path-taking flags (-I dir, -isystem dir, -include file, -o obj) when directory changed
      if (PATH_VALUE_FLAGS.has(tok) && i + 1 < args.length) {
        const val = args[++i];
        const rebasedVal = norm.rebased ? rebaseRelativePath(val, origDirectory, directory) : val;
        newArgs.push(tok, rebasedVal);
        continue;
      }

      // Rebase attached path flags (-I../include, -isystem../sys) when directory changed
      const attachedPrefix = PATH_ATTACHED_PREFIXES.find((p) => tok.startsWith(p) && tok.length > p.length);
      if (attachedPrefix && norm.rebased) {
        const val = tok.slice(attachedPrefix.length);
        newArgs.push(attachedPrefix + rebaseRelativePath(val, origDirectory, directory));
        continue;
      }

      // Rebase the source file token itself when normalized to projectRoot
      if (!tok.startsWith("-") && norm.absFile) {
        const tokAbs = pathMod.isAbsolute(tok) ? pathMod.normalize(tok) : pathMod.resolve(origDirectory, tok);
        if (tokAbs === norm.absFile) {
          newArgs.push(filePath);
          continue;
        }
      }

      newArgs.push(tok);
    }

    newArgs.push("-Wno-everything", ...extraArgs);
    converted.push({ directory, file: filePath, arguments: newArgs });
  }

  return {
    converted,
    stats: {
      inputEntries: rawEntries.length,
      processedEntries: converted.length,
      crossEntriesDetected,
      detectedPlatform: [...detectedPlatforms][0] || "default",
      probedDrivers,
      normalizedPathCount,
      filteredOutCount,
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    scipClang: process.env.SCIP_CLANG_BIN || "scip-clang",
    output: "index.scip",
    projectRoot: ".",
    branch: "main",
    token: process.env.CODE_MCP_ADMIN_TOKEN,
    adminUser: process.env.CODE_MCP_ADMIN_USER || "admin",
    adminPassword: process.env.CODE_MCP_ADMIN_PASSWORD,
    extraArgs: [],
    noProbe: false,
    convertOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少值`);
      return argv[++i];
    };
    if (a === "--compdb") opts.compdb = next();
    else if (a === "--out-compdb") opts.outCompdb = next();
    else if (a === "--scip-clang") opts.scipClang = next();
    else if (a === "--output") opts.output = next();
    else if (a === "--project-root") opts.projectRoot = next();
    else if (a === "--target") opts.target = next();
    else if (a === "--sysroot") opts.sysroot = next();
    else if (a === "--extra-arg") opts.extraArgs.push(next());
    else if (a === "--jobs") opts.jobs = Number(next());
    else if (a === "--sample") opts.sample = Number(next());
    else if (a === "--no-probe") opts.noProbe = true;
    else if (a === "--no-normalize-paths") opts.noNormalizePaths = true;
    else if (a === "--only-in-project-root") opts.onlyInProjectRoot = true;
    else if (a === "--convert-only") opts.convertOnly = true;
    else if (a === "--mcp-url") opts.mcpUrl = next();
    else if (a === "--repo") opts.repo = next();
    else if (a === "--branch") opts.branch = next();
    else if (a === "--variant" || a === "--platform") opts.variant = next();
    else if (a === "--sha") opts.sha = next();
    else if (a === "--token") opts.token = next();
    else if (a === "--admin-user") opts.adminUser = next();
    else if (a === "--admin-password") opts.adminPassword = next();
    else if (a === "-h" || a === "--help") opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

function printHelp() {
  console.log(`用法: node scripts/qnx-scip-index.mjs --compdb <compile_commands.json> [选项]

选项:
  --compdb <path>        原始 compile_commands.json 路径（必填）
  --out-compdb <path>    转换后的 Clang 兼容输出路径（默认同目录 compile_commands.clang.json）
  --scip-clang <path>    scip-clang 二进制路径（如 ./scip-clang-x86_64-linux）
  --output <path>        输出的 .scip 路径（默认 index.scip）
  --project-root <dir>   代码仓库根目录（默认当前目录；file 与 directory 将归一化到此根下）
  --target <triple>      显式指定 target triple（默认自动推断，如 aarch64-unknown-nto-8.0.0）
  --sysroot <dir>        显式指定 QNX sysroot（默认读取环境变量 QNX_TARGET）
  --extra-arg <arg>      附加传递给 Clang 的额外参数（可重复传入）
  --jobs <n>             scip-clang 并发线程数
  --sample <n>           仅抽样前 N 个文件快速实测 QNX 兼容性（如 --sample 10）
  --no-probe             跳过真实编译器 -E -v 探测
  --no-normalize-paths   保留原始绝对 file/directory 路径不做仓库根归一化
  --convert-only         仅转换 compile_commands.json，不执行 scip-clang
  --mcp-url <url>        索引完成后直接上传至 MCP Server（如 http://10.0.0.10:8071）
  --repo <repo_id>       上传目标仓库 ID（如 team/qnx-engine）
  --branch <branch>      上传目标分支名（默认 main）
  --variant <platform>   平台/构建变体标识（如 qnx / android / tbox，留空自动识别）
  --sha <commit_sha>     Commit SHA（留空自动读取 git HEAD）
  --admin-user <user>    MCP 管理员账号（默认 admin，或环境变量 CODE_MCP_ADMIN_USER）
  --admin-password <pw>  MCP 管理员密码（或环境变量 CODE_MCP_ADMIN_PASSWORD，走 Basic 鉴权）
  --token <admin_token>  可选：MCP ADMIN_TOKEN（默认读取 CODE_MCP_ADMIN_TOKEN）`);
}

function detectGitSha(projectRoot) {
  try {
    return (
      execFileSync("git", ["-C", projectRoot, "rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }).trim() || "unknown"
    );
  } catch {
    return "unknown";
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || !opts.compdb) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  const compdbPath = path.resolve(opts.compdb);
  if (!fs.existsSync(compdbPath)) {
    console.error(`[错误] 找不到 compile_commands.json: ${compdbPath}`);
    process.exit(1);
  }

  const rawEntries = JSON.parse(fs.readFileSync(compdbPath, "utf8"));
  if (!Array.isArray(rawEntries)) {
    console.error("[错误] compile_commands.json 格式无效（根节点应为 JSON 数组）");
    process.exit(1);
  }

  const outCompdb = opts.outCompdb
    ? path.resolve(opts.outCompdb)
    : path.join(path.dirname(compdbPath), "compile_commands.clang.json");

  const projectRoot = isPosixStylePath(opts.projectRoot)
    ? path.posix.normalize(opts.projectRoot)
    : path.resolve(opts.projectRoot);

  console.log(`[1/3] 正在分析并转换 ${compdbPath} (共 ${rawEntries.length} 条编译记录)...`);
  const { converted, stats } = convertCompileCommands(rawEntries, {
    explicitTarget: opts.target,
    explicitSysroot: opts.sysroot,
    projectRoot,
    normalizePaths: !opts.noNormalizePaths,
    onlyInProjectRoot: Boolean(opts.onlyInProjectRoot),
    extraArgs: opts.extraArgs,
    enableProbe: !opts.noProbe,
    sampleLimit: opts.sample,
  });
  fs.writeFileSync(outCompdb, JSON.stringify(converted, null, 2), "utf8");
  console.log(
    `      转换完成 -> ${outCompdb}\n` +
      `      处理条数: ${stats.processedEntries}/${stats.inputEntries} | ` +
      `识别交叉编译平台: ${stats.detectedPlatform} (${stats.crossEntriesDetected} 条) | ` +
      `路径归一化: ${stats.normalizedPathCount} 条 | ` +
      `实测探测驱动: ${stats.probedDrivers}`
  );

  if (opts.convertOnly) return;

  const scipBin = resolveExecutable(opts.scipClang);
  if (!scipBin) {
    console.error(
      `[错误] 找不到 scip-clang 可执行文件: ${opts.scipClang}\n` +
        `请通过 --scip-clang ./scip-clang-x86_64-linux 指定路径（Linux 上请先 chmod +x）。`
    );
    process.exit(1);
  }

  const outScip = path.resolve(opts.output);
  const scipArgs = [
    `--compdb-path=${outCompdb}`,
    `--index-output-path=${outScip}`,
    "--log-level=info",
  ];
  if (opts.jobs && opts.jobs > 0) scipArgs.push(`--jobs=${opts.jobs}`);

  console.log(`[2/3] 正在运行 scip-clang: ${scipBin} ${scipArgs.join(" ")}`);
  const runRes = spawnSync(scipBin, scipArgs, { cwd: projectRoot, stdio: "inherit" });
  if (!fs.existsSync(outScip) || fs.statSync(outScip).size === 0) {
    console.error(`[错误] scip-clang 未生成有效索引文件 (exit=${runRes.status})`);
    process.exit(runRes.status || 1);
  }

  const sizeMb = (fs.statSync(outScip).size / (1024 * 1024)).toFixed(2);
  console.log(`      索引生成完成 -> ${outScip} (${sizeMb} MB, exit=${runRes.status})`);

  if (opts.mcpUrl) {
    if (!opts.repo) {
      console.error("[错误] 指定 --mcp-url 时必须同时提供 --repo <仓库ID>");
      process.exit(1);
    }
    const sha = opts.sha || detectGitSha(projectRoot);
    const variant = opts.variant || stats.detectedPlatform || "default";
    const qs = new URLSearchParams({
      repo: opts.repo,
      branch: opts.branch,
      variant,
      sha,
    }).toString();
    const url = `${opts.mcpUrl.replace(/\/+$/, "")}/admin/scip/upload?${qs}`;
    console.log(`[3/3] 正在上传 ${path.basename(outScip)} 至 ${url}...`);
    const headers = { "Content-Type": "application/octet-stream" };
    if (opts.token) {
      headers["X-Admin-Token"] = opts.token;
    } else if (opts.adminPassword) {
      headers["Authorization"] =
        "Basic " + Buffer.from(`${opts.adminUser}:${opts.adminPassword}`, "utf8").toString("base64");
    }
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: fs.readFileSync(outScip),
    });
    const text = await resp.text();
    if (!resp.ok) {
      console.error(`[错误] 上传失败 HTTP ${resp.status}: ${text}`);
      process.exit(1);
    }
    console.log(`      上传成功: ${text}`);
  } else {
    console.log("[3/3] 未指定 --mcp-url，跳过自动上传（可稍后加上 --mcp-url 直接推送）。");
  }

  if (runRes.status && runRes.status !== 0) process.exit(runRes.status);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (invokedPath && invokedPath.toLowerCase() === selfPath.toLowerCase()) {
  main().catch((err) => {
    console.error("[错误]", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
