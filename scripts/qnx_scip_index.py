#!/usr/bin/env python3
"""
QNX / 交叉编译 C/C++ compile_commands.json 自动适配 + scip-clang 索引 + 上传一体化工具
（纯 Python 3 标准库，零第三方依赖，专为 Linux x86_64 -> aarch64-nto-qnx 等交叉编译构建机设计）

核心解决的问题：
  scip-clang 内置 Clang 21，不像 clangd 支持 --query-driver；直接喂入 QNX 的 qcc / q++ /
  ntoaarch64-g++ compile_commands.json 会因为驱动参数不兼容与 sysroot 系统头文件缺失而报错。

本脚本会自动完成：
  1. 探测原始 compile_commands.json 中的真实交叉编译器（qcc / q++ / aarch64-*-nto-qnx*-g++ 等）
  2. 执行一次真实编译器 `-E -v` 提取精确的系统头文件搜索路径（-isystem）与关键 QNX 目标宏
  3. 自动清洗 qcc/GCC 专属参数（如 -Vgcc_ntoaarch64le、-Y_gpp、-Wc,...、-Werror 等），
     注入 --target=aarch64-unknown-nto-qnx7.1.0（可配置）与 --sysroot=$QNX_TARGET
  4. 支持 --sample 10 先用前 10 个文件 10 秒内快速实测 QNX 兼容性
  5. 调用 scip-clang 生成 index.scip，并可选直接 POST 上传至 multi-repo-code-mcp 服务端

使用示例：
  # 第一步：先抽样 10 个文件快速验证 QNX 兼容性（10 秒出结果）
  python3 scripts/qnx_scip_index.py \\
    --compdb build/compile_commands.json \\
    --scip-clang ./scip-clang-x86_64-linux \\
    --sample 10

  # 第二步：全量生成并直接推送到 MCP 服务端
  python3 scripts/qnx_scip_index.py \\
    --compdb build/compile_commands.json \\
    --scip-clang ./scip-clang-x86_64-linux \\
    --mcp-url http://10.0.0.10:3100 \\
    --repo team/qnx-engine \\
    --branch main \\
    --token "$CODE_MCP_ADMIN_TOKEN"
"""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

CPP_EXTS = {".cc", ".cpp", ".cxx", ".c++", ".hh", ".hpp", ".hxx", ".mm"}

# GCC/QNX-only flags that Clang rejects or that harm indexing tolerance
DROP_EXACT_FLAGS = {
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
}

DROP_PREFIX_FLAGS = (
    "-V",  # QNX qcc target selector e.g. -Vgcc_ntoaarch64le
    "-Y",  # QNX qcc C++ stdlib selector e.g. -Y_gpp / -Y_cxx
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
)

# Flags that consume the next argv token and should be dropped for QNX/qcc
DROP_WITH_VALUE_FLAGS = {"-V", "-Y", "-B", "-specs"}

# Safe target/QNX macros worth forwarding from the real cross-compiler
MACRO_ALLOW_PREFIXES = (
    "__QNX",
    "_QNX",
    "__NTO",
    "_NTO_",
    "__LITTLEENDIAN__",
    "__BIGENDIAN__",
    "__aarch64__",
    "__AARCH64",
    "__ARM_ARCH",
    "__ARM_NEON",
    "__unix",
    "__ELF__",
)


def is_cpp_entry(compiler: str, file_path: str, args: Sequence[str]) -> bool:
    ext = Path(file_path).suffix.lower()
    if ext in CPP_EXTS:
        return True
    base = Path(compiler).name.lower()
    if any(tok in base for tok in ("g++", "q++", "clang++", "c++")):
        return True
    for i, a in enumerate(args):
        if a in ("-lang-c++", "-xc++") or a.startswith("-Y_gpp") or a.startswith("-Y_cxx"):
            return True
        if a == "-x" and i + 1 < len(args) and "c++" in args[i + 1]:
            return True
    return False


def is_qnx_compiler(compiler: str, args: Sequence[str]) -> bool:
    low = compiler.lower()
    if any(k in low for k in ("qcc", "q++", "nto", "qnx")):
        return True
    for a in args:
        if "nto" in a.lower() or "qnx" in a.lower():
            return True
    return bool(os.environ.get("QNX_TARGET"))


def infer_qnx_target_triple(
    compiler: str,
    args: Sequence[str],
    sysroot: Optional[str],
    explicit_target: Optional[str],
) -> Optional[str]:
    if explicit_target:
        return explicit_target

    joined = " ".join([compiler, *args, sysroot or "", os.environ.get("QNX_TARGET", "")]).lower()
    if not any(k in joined for k in ("qnx", "nto", "qcc", "q++")):
        return None

    # Inspect compiler basename and target flags first (avoid matching host path like /host/linux/x86_64/!)
    compiler_name = Path(compiler).name.lower()
    target_hints = " ".join([compiler_name, *[a.lower() for a in args]])

    arch = "aarch64"
    if "aarch64" in target_hints or "ntoaarch64" in target_hints:
        arch = "aarch64"
    elif "ntox86_64" in target_hints or "x86_64-unknown-nto" in target_hints or "x86_64-pc-nto" in target_hints:
        arch = "x86_64"
    elif "armle" in target_hints or "armv7" in target_hints or "ntoarm" in target_hints:
        arch = "armv7"

    version = "7.1.0"
    if "qnx800" in joined or "qnx8.0" in joined or "8.0.0" in joined:
        version = "8.0.0"
    elif "qnx700" in joined or "qnx7.0" in joined or "7.0.0" in joined:
        version = "7.0.0"
    elif "qnx710" in joined or "qnx7.1" in joined or "7.1.0" in joined:
        version = "7.1.0"

    return f"{arch}-unknown-nto-qnx{version}"


def extract_driver_probe_flags(compiler: str, args: Sequence[str]) -> List[str]:
    """Collects target-selection flags (-V, -Y, --sysroot, -std=...) for querying the real driver."""
    probe_flags: List[str] = []
    i = 1
    while i < len(args):
        a = args[i]
        if a in ("-V", "-Y", "--sysroot") and i + 1 < len(args):
            probe_flags.extend([a, args[i + 1]])
            i += 2
            continue
        if a.startswith(("-V", "-Y", "--sysroot=", "-std=")):
            probe_flags.append(a)
        i += 1
    return probe_flags


def probe_compiler_driver(
    compiler: str,
    is_cpp: bool,
    probe_flags: Sequence[str],
    cwd: str,
) -> Tuple[List[str], List[str]]:
    """
    Emulates `clangd --query-driver`: executes the real cross-compiler once with
    `-E -v` (to discover exact -isystem include dirs) and `-dM -E` (for QNX target macros).
    """
    resolved = shutil.which(compiler) or (compiler if os.path.exists(compiler) else None)
    if not resolved:
        return [], []

    lang = "c++" if is_cpp else "c"
    null_dev = "/dev/null" if os.name != "nt" else "NUL"
    includes: List[str] = []
    macros: List[str] = []

    # 1. System include search list
    try:
        cmd = [resolved, *probe_flags, "-E", "-x", lang, "-v", null_dev]
        proc = subprocess.run(
            cmd,
            cwd=cwd if os.path.isdir(cwd) else None,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
        )
        in_block = False
        for line in proc.stderr.splitlines():
            stripped = line.strip()
            if stripped.startswith("#include <...> search starts here:"):
                in_block = True
                continue
            if stripped.startswith("End of search list."):
                in_block = False
                break
            if in_block and stripped:
                # Skip GCC private include-fixed which can conflict with Clang's built-in headers
                if stripped.endswith("include-fixed"):
                    continue
                norm = os.path.normpath(stripped)
                if os.path.isdir(norm) and norm not in includes:
                    includes.append(norm)
    except Exception:
        pass

    # 2. Target predefined macros (strictly allow-listed QNX/arch macros)
    try:
        cmd = [resolved, *probe_flags, "-dM", "-E", "-x", lang, null_dev]
        proc = subprocess.run(
            cmd,
            cwd=cwd if os.path.isdir(cwd) else None,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
        )
        for line in proc.stdout.splitlines():
            m = re.match(r"^#define\s+([A-Za-z_]\w*)(?:\s+(.*))?$", line.strip())
            if not m:
                continue
            name, val = m.group(1), (m.group(2) or "").strip()
            if any(name.startswith(p) for p in MACRO_ALLOW_PREFIXES):
                macros.append(f"-D{name}={val}" if val else f"-D{name}")
    except Exception:
        pass

    return includes, macros


def parse_entry_args(entry: dict) -> List[str]:
    if isinstance(entry.get("arguments"), list) and entry["arguments"]:
        return [str(x) for x in entry["arguments"]]
    cmd = entry.get("command")
    if isinstance(cmd, str) and cmd.strip():
        return shlex.split(cmd)
    return []


def convert_compile_commands(
    raw_entries: Sequence[dict],
    explicit_target: Optional[str] = None,
    explicit_sysroot: Optional[str] = None,
    extra_args: Sequence[str] = (),
    enable_probe: bool = True,
    sample_limit: Optional[int] = None,
) -> Tuple[List[dict], dict]:
    entries = list(raw_entries[:sample_limit]) if sample_limit and sample_limit > 0 else list(raw_entries)
    probe_cache: Dict[Tuple[str, bool, Tuple[str, ...]], Tuple[List[str], List[str]]] = {}
    converted: List[dict] = []
    qnx_detected_count = 0
    probed_drivers = 0

    for entry in entries:
        args = parse_entry_args(entry)
        if not args:
            continue

        directory = str(entry.get("directory") or os.getcwd())
        file_path = str(entry.get("file") or "")
        orig_compiler = args[0]
        is_cpp = is_cpp_entry(orig_compiler, file_path, args)
        is_qnx = is_qnx_compiler(orig_compiler, args)
        if is_qnx:
            qnx_detected_count += 1

        sysroot = explicit_sysroot or os.environ.get("QNX_TARGET")
        target_triple = infer_qnx_target_triple(orig_compiler, args, sysroot, explicit_target)

        # Probe real cross-compiler once per unique signature
        probed_includes: List[str] = []
        probed_macros: List[str] = []
        if enable_probe and is_qnx:
            pflags = tuple(extract_driver_probe_flags(orig_compiler, args))
            cache_key = (orig_compiler, is_cpp, pflags)
            if cache_key not in probe_cache:
                probe_cache[cache_key] = probe_compiler_driver(orig_compiler, is_cpp, pflags, directory)
                if probe_cache[cache_key][0] or probe_cache[cache_key][1]:
                    probed_drivers += 1
            probed_includes, probed_macros = probe_cache[cache_key]

        new_args: List[str] = ["clang++" if is_cpp else "clang"]
        if target_triple:
            new_args.append(f"--target={target_triple}")
        if sysroot:
            new_args.append(f"--sysroot={sysroot}")

        # Inject QNX fallback macros & sysroot include paths when probe didn't run (or offline conversion)
        existing_defines = set()
        if is_qnx:
            if probed_macros:
                for mflag in probed_macros:
                    new_args.append(mflag)
                    existing_defines.add(mflag.split("=")[0])
            else:
                for fallback_def in ("-D__QNX__", "-D__QNXNTO__", "-D__LITTLEENDIAN__", "-D__aarch64__"):
                    new_args.append(fallback_def)
                    existing_defines.add(fallback_def)

            if probed_includes:
                for inc in probed_includes:
                    new_args.extend(["-isystem", inc])
            elif sysroot:
                # Standard QNX 7.x / 8.x sysroot include candidates (preserve POSIX slashes for Linux paths)
                join_fn = posixpath.join if sysroot.startswith("/") else os.path.join
                candidates = [join_fn(sysroot, "usr", "include")]
                if is_cpp:
                    candidates.insert(0, join_fn(sysroot, "usr", "include", "c++", "v1"))
                for cand in candidates:
                    if os.path.isdir(cand) or not os.path.exists(sysroot):
                        new_args.extend(["-isystem", cand])

        # Translate remaining flags cleanly
        has_target = bool(target_triple)
        has_sysroot = bool(sysroot)
        i = 1
        while i < len(args):
            tok = args[i]

            # Unwrap QNX -Wc,<a,b> and -Wp,<a,b>
            if tok.startswith("-Wc,") or tok.startswith("-Wp,"):
                sub_tokens = [s for s in tok[4:].split(",") if s]
                for sub in sub_tokens:
                    if sub in DROP_EXACT_FLAGS or sub.startswith(DROP_PREFIX_FLAGS):
                        continue
                    new_args.append(sub)
                i += 1
                continue

            if tok in DROP_WITH_VALUE_FLAGS:
                i += 2
                continue

            if tok in DROP_EXACT_FLAGS or tok.startswith(DROP_PREFIX_FLAGS):
                i += 1
                continue

            if tok == "--sysroot" and i + 1 < len(args):
                if not has_sysroot:
                    new_args.extend([tok, args[i + 1]])
                    has_sysroot = True
                i += 2
                continue
            if tok.startswith("--sysroot="):
                if not has_sysroot:
                    new_args.append(tok)
                    has_sysroot = True
                i += 1
                continue

            if tok in ("-target", "--target") and i + 1 < len(args):
                if not has_target:
                    new_args.extend(["--target=" + args[i + 1]])
                    has_target = True
                i += 2
                continue
            if tok.startswith("--target="):
                if not has_target:
                    new_args.append(tok)
                    has_target = True
                i += 1
                continue

            # Drop linker libs if accidentally present in compile command
            if tok.startswith("-l") and len(tok) > 2 and not tok.startswith("-lang"):
                i += 1
                continue

            new_args.append(tok)
            i += 1

        # Silence warnings so Clang vs GCC warning differences never pollute/abort indexing
        new_args.append("-Wno-everything")
        for extra in extra_args:
            new_args.append(extra)

        converted.append(
            {
                "directory": directory,
                "file": file_path,
                "arguments": new_args,
            }
        )

    stats = {
        "inputEntries": len(raw_entries),
        "processedEntries": len(converted),
        "qnxEntriesDetected": qnx_detected_count,
        "probedDrivers": probed_drivers,
    }
    return converted, stats


def upload_scip_to_mcp(
    scip_path: Path,
    mcp_url: str,
    repo_id: str,
    branch: str,
    commit_sha: str,
    admin_token: Optional[str],
) -> dict:
    base = mcp_url.rstrip("/")
    qs = urllib.parse.urlencode({"repo": repo_id, "branch": branch, "sha": commit_sha})
    url = f"{base}/admin/scip/upload?{qs}"
    payload = scip_path.read_bytes()
    headers = {"Content-Type": "application/octet-stream"}
    if admin_token:
        headers["X-Admin-Token"] = admin_token

    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return json.loads(body) if body else {"ok": True}
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"上传失败 HTTP {err.code}: {detail}") from err


def detect_git_sha(project_root: Path) -> str:
    try:
        proc = subprocess.run(
            ["git", "-C", str(project_root), "rev-parse", "--short", "HEAD"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
        sha = proc.stdout.strip()
        return sha or "unknown"
    except Exception:
        return "unknown"


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="QNX / 交叉编译 compile_commands.json 自动适配 + scip-clang 索引与上传脚本"
    )
    parser.add_argument("--compdb", required=True, help="原始 compile_commands.json 路径")
    parser.add_argument(
        "--out-compdb",
        help="转换后的 Clang 兼容 compile_commands 输出路径（默认同目录下 compile_commands.clang.json）",
    )
    parser.add_argument(
        "--scip-clang",
        default=os.environ.get("SCIP_CLANG_BIN", "scip-clang"),
        help="scip-clang 可执行文件路径（例如 ./scip-clang-x86_64-linux）",
    )
    parser.add_argument("--output", default="index.scip", help="输出 .scip 索引路径（默认 index.scip）")
    parser.add_argument("--project-root", default=".", help="代码仓库根目录（默认当前目录）")
    parser.add_argument("--target", help="显式指定 Clang target triple（默认自动推断，如 aarch64-unknown-nto-qnx7.1.0）")
    parser.add_argument("--sysroot", help="显式指定 QNX sysroot（默认读取环境变量 QNX_TARGET）")
    parser.add_argument("--extra-arg", action="append", default=[], help="附加传递给 Clang 的额外参数（可重复）")
    parser.add_argument("--jobs", type=int, help="scip-clang 并发线程数（默认自动）")
    parser.add_argument("--sample", type=int, help="仅抽样前 N 个文件快速验证 QNX 兼容性（例如 --sample 10）")
    parser.add_argument("--no-probe", action="store_true", help="跳过真实编译器 -E -v 探测（仅纯文本规则转换）")
    parser.add_argument("--convert-only", action="store_true", help="仅转换 compile_commands.json，不执行 scip-clang")
    parser.add_argument("--mcp-url", help="可选：索引完成后自动上传至 MCP Server 地址（如 http://10.0.0.10:3100）")
    parser.add_argument("--repo", help="上传目标仓库 ID（如 team/qnx-engine）")
    parser.add_argument("--branch", default="main", help="上传目标分支名（默认 main）")
    parser.add_argument("--sha", help="Commit SHA（留空自动读取当前 git HEAD）")
    parser.add_argument("--token", default=os.environ.get("CODE_MCP_ADMIN_TOKEN"), help="MCP ADMIN_TOKEN")

    args = parser.parse_args(argv)
    compdb_path = Path(args.compdb).resolve()
    if not compdb_path.is_file():
        print(f"[错误] 找不到 compile_commands.json: {compdb_path}", file=sys.stderr)
        return 1

    raw_entries = json.loads(compdb_path.read_text(encoding="utf-8"))
    if not isinstance(raw_entries, list):
        print("[错误] compile_commands.json 格式无效（根节点应为 JSON 数组）", file=sys.stderr)
        return 1

    out_compdb = (
        Path(args.out_compdb).resolve()
        if args.out_compdb
        else compdb_path.with_name("compile_commands.clang.json")
    )

    print(f"[1/3] 正在分析并转换 {compdb_path} (共 {len(raw_entries)} 条编译记录)...")
    converted, stats = convert_compile_commands(
        raw_entries,
        explicit_target=args.target,
        explicit_sysroot=args.sysroot,
        extra_args=args.extra_arg,
        enable_probe=not args.no_probe,
        sample_limit=args.sample,
    )
    out_compdb.write_text(json.dumps(converted, indent=2, ensure_ascii=False), encoding="utf-8")
    print(
        f"      转换完成 -> {out_compdb}\n"
        f"      处理条数: {stats['processedEntries']}/{stats['inputEntries']} | "
        f"识别 QNX 条目: {stats['qnxEntriesDetected']} | "
        f"实测探测驱动: {stats['probedDrivers']}"
    )

    if args.convert_only:
        return 0

    scip_bin = shutil.which(args.scip_clang) or (args.scip_clang if os.path.exists(args.scip_clang) else None)
    if not scip_bin:
        print(
            f"[错误] 找不到 scip-clang 可执行文件: {args.scip_clang}\n"
            f"请通过 --scip-clang ./scip-clang-x86_64-linux 指定二进制路径（Linux 上记得先 chmod +x）。",
            file=sys.stderr,
        )
        return 1

    out_scip = Path(args.output).resolve()
    project_root = Path(args.project_root).resolve()
    scip_cmd = [
        scip_bin,
        f"--compdb-path={out_compdb}",
        f"--index-output-path={out_scip}",
        "--log-level=info",
    ]
    if args.jobs and args.jobs > 0:
        scip_cmd.append(f"--jobs={args.jobs}")

    print(f"[2/3] 正在运行 scip-clang: {' '.join(scip_cmd)}")
    run_res = subprocess.run(scip_cmd, cwd=str(project_root))
    if not out_scip.is_file() or out_scip.stat().st_size == 0:
        print(f"[错误] scip-clang 未能生成有效的索引文件 (exit={run_res.returncode})", file=sys.stderr)
        return run_res.returncode or 1

    size_mb = out_scip.stat().st_size / (1024 * 1024)
    print(f"      索引生成完成 -> {out_scip} ({size_mb:.2f} MB, exit={run_res.returncode})")

    if args.mcp_url:
        if not args.repo:
            print("[错误] 指定 --mcp-url 时必须同时提供 --repo <仓库ID>", file=sys.stderr)
            return 1
        sha = args.sha or detect_git_sha(project_root)
        print(f"[3/3] 正在上传 {out_scip.name} 至 {args.mcp_url} (repo={args.repo}, branch={args.branch}, sha={sha})...")
        resp = upload_scip_to_mcp(out_scip, args.mcp_url, args.repo, args.branch, sha, args.token)
        print(f"      上传成功: {json.dumps(resp, ensure_ascii=False)}")
    else:
        print("[3/3] 未指定 --mcp-url，跳过自动上传（可稍后用 curl 或加上 --mcp-url 上传）。")

    return 0 if run_res.returncode == 0 else run_res.returncode


if __name__ == "__main__":
    raise SystemExit(main())
