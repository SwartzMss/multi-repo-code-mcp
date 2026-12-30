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

const QNX_CLANG_COMPAT_MACROS = [
  "-DQNX_LIBM_BUILTINS=1",
  "-D_LIBCPP_HAS_THREAD_API_PTHREAD=1",
  "-D__bvap=0",
  "-D__bvap_len=0",
  "-D__NTO_FORTIFY_LEVEL=0",
];

const PATH_VALUE_FLAGS = new Set(["-I", "-isystem", "-iquote", "-include", "-imacros", "-F", "-o"]);
const PATH_ATTACHED_PREFIXES = ["-I", "-isystem", "-iquote", "-F"];

export interface RawCompdbEntry {
  directory?: string;
  file?: string;
  command?: string;
  arguments?: unknown[];
}

export interface ConvertedCompdbEntry {
  directory: string;
  file: string;
  arguments: string[];
}

export interface DriverProbeResult {
  includes: string[];
  macros: string[];
}

export type DriverProbeFn = (
  compiler: string,
  isCpp: boolean,
  probeFlags: string[],
  cwd: string
) => Promise<DriverProbeResult>;

export interface ConvertCompdbOptions {
  explicitTarget?: string;
  explicitSysroot?: string;
  remoteQnxTarget?: string;
  projectRoot?: string;
  normalizePaths?: boolean;
  onlyInProjectRoot?: boolean;
  extraArgs?: string[];
  enableProbe?: boolean;
  probeDriver?: DriverProbeFn;
  probeCache?: Map<string, DriverProbeResult>;
  sampleLimit?: number;
}

export interface ConvertCompdbStats {
  inputEntries: number;
  processedEntries: number;
  crossEntriesDetected: number;
  detectedPlatform: string;
  probedDrivers: number;
  normalizedPathCount: number;
  filteredOutCount: number;
}

export function splitShellCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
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

function parseEntryArgs(entry: RawCompdbEntry): string[] {
  if (Array.isArray(entry.arguments) && entry.arguments.length > 0) {
    return entry.arguments.map(String);
  }
  if (typeof entry.command === "string" && entry.command.trim()) {
    return splitShellCommand(entry.command);
  }
  return [];
}

function isCppEntry(compiler: string, filePath: string, args: string[]): boolean {
  const ext = path.posix.extname(filePath.replace(/\\/g, "/")).toLowerCase();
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

function detectCrossPlatform(compiler: string, args: string[], remoteQnxTarget?: string): string {
  const compilerName = path.posix.basename(compiler.replace(/\\/g, "/")).toLowerCase();
  const hints = [compilerName, ...args.map((a) => a.toLowerCase())].join(" ");
  if (["qcc", "q++", "nto", "qnx"].some((k) => hints.includes(k))) return "qnx";
  if (hints.includes("android") || hints.includes("ndk")) return "android";
  if (
    ["aarch64-linux", "arm-linux", "poky-linux", "oe-linux", "tbox"].some((k) => hints.includes(k))
  ) {
    return "tbox";
  }
  if (remoteQnxTarget) return "qnx";
  return "default";
}

function inferCrossTargetTriple(
  compiler: string,
  args: string[],
  sysroot: string | undefined,
  explicitTarget: string | undefined,
  remoteQnxTarget: string | undefined
): string | undefined {
  if (explicitTarget) return explicitTarget;
  const platform = detectCrossPlatform(compiler, args, remoteQnxTarget);
  const compilerName = path.posix.basename(compiler.replace(/\\/g, "/")).toLowerCase();
  const targetHints = [compilerName, ...args.map((a) => a.toLowerCase())].join(" ");
  const joined = [compiler, ...args, sysroot || "", remoteQnxTarget || ""].join(" ").toLowerCase();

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
    if (joined.includes("qnx800") || joined.includes("qnx8.0") || joined.includes("8.0.0")) {
      version = "8.0.0";
    } else if (joined.includes("qnx700") || joined.includes("qnx7.0") || joined.includes("7.0.0")) {
      version = "7.0.0";
    }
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

function extractDriverProbeFlags(args: string[]): string[] {
  const probeFlags: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if ((a === "-V" || a === "-Y" || a === "--sysroot") && i + 1 < args.length) {
      probeFlags.push(a, args[i + 1]);
      i += 1;
      continue;
    }
    if (
      a.startsWith("-V") ||
      a.startsWith("-Y") ||
      a.startsWith("--sysroot=") ||
      a.startsWith("-std=")
    ) {
      probeFlags.push(a);
    }
  }
  return probeFlags;
}

export function parseDriverIncludesOutput(stderr: string): string[] {
  const includes: string[] = [];
  let inBlock = false;
  for (const rawLine of (stderr || "").split(/\r?\n/)) {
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
      const norm = path.posix.normalize(line);
      if (norm.startsWith("/") && !includes.includes(norm)) {
        includes.push(norm);
      }
    }
  }
  return includes;
}

export function parseDriverMacrosOutput(stdout: string): string[] {
  const macros: string[] = [];
  for (const rawLine of (stdout || "").split(/\r?\n/)) {
    const m = /^#define\s+([A-Za-z_]\w*)(?:\s+(.*))?$/.exec(rawLine.trim());
    if (!m) continue;
    const name = m[1];
    const val = (m[2] || "").trim();
    if (MACRO_ALLOW_PREFIXES.some((p) => name.startsWith(p))) {
      macros.push(val ? `-D${name}=${val}` : `-D${name}`);
    }
  }
  return macros;
}

function isPosixStylePath(p: string | undefined): boolean {
  return Boolean(p && p.startsWith("/") && !p.startsWith("//"));
}

function rebaseRelativePath(rawPath: string, fromDir: string, toDir: string): string {
  if (!rawPath) return rawPath;
  const usePosix = isPosixStylePath(fromDir) && isPosixStylePath(toDir);
  const p = usePosix ? path.posix : path;
  if (p.isAbsolute(rawPath)) return rawPath;
  const abs = p.resolve(fromDir, rawPath);
  const rel = p.relative(toDir, abs);
  return rel || ".";
}

function normalizePathToProjectRoot(
  rawFile: string,
  origDirectory: string,
  projectRoot?: string
): { directory: string; file: string; absFile?: string; rebased: boolean } {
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

/**
 * Rewrites a cross-compiled `compile_commands.json` into standard Clang invocations right on the
 * local MCP server, optionally probing the remote cross-compiler over SSH (zero remote Node.js needed).
 */
export async function convertCompileCommandsAsync(
  rawEntries: RawCompdbEntry[],
  options: ConvertCompdbOptions = {}
): Promise<{ converted: ConvertedCompdbEntry[]; stats: ConvertCompdbStats }> {
  const {
    explicitTarget,
    explicitSysroot,
    remoteQnxTarget,
    projectRoot,
    normalizePaths = true,
    onlyInProjectRoot = false,
    extraArgs = [],
    enableProbe = true,
    probeDriver,
    sampleLimit,
  } = options;

  const probeCache = options.probeCache ?? new Map<string, DriverProbeResult>();
  const converted: ConvertedCompdbEntry[] = [];
  let crossEntriesDetected = 0;
  let probedDrivers = 0;
  let normalizedPathCount = 0;
  let filteredOutCount = 0;
  const detectedPlatforms = new Set<string>();

  for (const entry of rawEntries) {
    if (sampleLimit && sampleLimit > 0 && converted.length >= sampleLimit) break;
    const args = parseEntryArgs(entry);
    if (args.length === 0) continue;

    const origDirectory = String(entry.directory || projectRoot || "/");
    const origFile = String(entry.file || "");
    const origCompiler = args[0];
    const isCpp = isCppEntry(origCompiler, origFile, args);
    const platform = detectCrossPlatform(origCompiler, args, remoteQnxTarget);
    const isCross = platform !== "default";

    const norm =
      normalizePaths || onlyInProjectRoot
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
      explicitSysroot || (platform === "qnx" ? remoteQnxTarget : undefined) || undefined;

    let probedIncludes: string[] = [];
    let probedMacros: string[] = [];
    if (enableProbe && isCross && probeDriver) {
      const pflags = extractDriverProbeFlags(args);
      const key = JSON.stringify([origCompiler, isCpp, pflags]);
      if (!probeCache.has(key)) {
        const res = await probeDriver(origCompiler, isCpp, pflags, origDirectory).catch(() => ({
          includes: [],
          macros: [],
        }));
        probeCache.set(key, res);
        if (res.includes.length > 0 || res.macros.length > 0) probedDrivers += 1;
      }
      const cached = probeCache.get(key)!;
      probedIncludes = cached.includes;
      probedMacros = cached.macros;
    }

    let targetTriple = inferCrossTargetTriple(
      origCompiler,
      args,
      sysroot,
      explicitTarget,
      remoteQnxTarget
    );
    if (!explicitTarget && platform === "qnx" && targetTriple && probedMacros.length > 0) {
      const ntoVer = probedMacros.find((m) => m.startsWith("-D_NTO_VERSION="));
      if (ntoVer) {
        const code = ntoVer.split("=")[1];
        if (code === "800") targetTriple = targetTriple.replace(/-nto-[0-9.]+$/, "-nto-8.0.0");
        else if (code === "710") targetTriple = targetTriple.replace(/-nto-[0-9.]+$/, "-nto-7.1.0");
        else if (code === "700") targetTriple = targetTriple.replace(/-nto-[0-9.]+$/, "-nto-7.0.0");
      }
    }

    const newArgs: string[] = [isCpp ? "clang++" : "clang"];
    if (targetTriple) newArgs.push(`--target=${targetTriple}`);
    if (sysroot) newArgs.push(`--sysroot=${sysroot}`);

    if (isCross) {
      if (probedMacros.length > 0) {
        newArgs.push(...probedMacros);
      } else if (platform === "qnx") {
        newArgs.push(
          "-D__QNX__",
          "-D__QNXNTO__",
          "-D__LITTLEENDIAN__",
          "-D__aarch64__",
          "-D__AARCH64EL__"
        );
      } else if (platform === "android") {
        newArgs.push("-D__ANDROID__", "-D__aarch64__");
      } else if (platform === "tbox") {
        newArgs.push("-D__linux__", "-D__aarch64__");
      }

      if (platform === "qnx") {
        newArgs.push(...QNX_CLANG_COMPAT_MACROS);
      }

      if (probedIncludes.length > 0) {
        for (const inc of probedIncludes) newArgs.push("-isystem", inc);
      } else if (sysroot && platform === "qnx") {
        const joinFn = sysroot.startsWith("/") ? path.posix.join : path.join;
        if (isCpp) newArgs.push("-isystem", joinFn(sysroot, "usr", "include", "c++", "v1"));
        newArgs.push("-isystem", joinFn(sysroot, "usr", "include"));
      }
    }

    let hasTarget = Boolean(targetTriple);
    let hasSysroot = Boolean(sysroot);
    const usePosix = isPosixStylePath(origDirectory) && isPosixStylePath(directory);
    const pathMod = usePosix ? path.posix : path;

    for (let i = 1; i < args.length; i++) {
      const tok = args[i];

      if (tok.startsWith("-Wc,") || tok.startsWith("-Wp,")) {
        for (const sub of tok.slice(4).split(",").filter(Boolean)) {
          if (DROP_EXACT_FLAGS.has(sub) || DROP_PREFIX_FLAGS.some((p) => sub.startsWith(p))) {
            continue;
          }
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

      if (tok.startsWith("-l") && tok.length > 2 && !tok.startsWith("-lang")) {
        continue;
      }

      if (PATH_VALUE_FLAGS.has(tok) && i + 1 < args.length) {
        const val = args[++i];
        const rebasedVal = norm.rebased ? rebaseRelativePath(val, origDirectory, directory) : val;
        newArgs.push(tok, rebasedVal);
        continue;
      }

      const attachedPrefix = PATH_ATTACHED_PREFIXES.find(
        (p) => tok.startsWith(p) && tok.length > p.length
      );
      if (attachedPrefix && norm.rebased) {
        const val = tok.slice(attachedPrefix.length);
        newArgs.push(attachedPrefix + rebaseRelativePath(val, origDirectory, directory));
        continue;
      }

      if (!tok.startsWith("-") && norm.absFile) {
        const tokAbs = pathMod.isAbsolute(tok)
          ? pathMod.normalize(tok)
          : pathMod.resolve(origDirectory, tok);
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
