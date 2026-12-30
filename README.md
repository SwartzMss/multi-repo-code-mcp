基于 [sourcegraph/scip-clang v0.4.3](https://github.com/sourcegraph/scip-clang/releases/tag/v0.4.3) 的非官方 Linux x86_64 兼容构建，面向 Ubuntu 20.04（glibc 2.31）。本标签仅用于分发工具，MCP 服务版本不变。

下载 **scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz** 和同名 .sha256 文件。本分支仅包含工具发行文件。

```sh
sha256sum -c scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz.sha256
tar -xzf scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz
cd scip-clang-0.4.3-linux-x86_64-glibc2.31
./smoke-test.sh
realpath ./run-scip-clang
```

将最后输出的绝对路径填入远程节点 scipClangPath。保留整个目录，避免用单文件分发覆盖它。包内含 Clang 内建头文件及仅供索引器探测的脚本，不含完整编译器或 QNX SDK。

使用 LLVM/Clang 21.1.5，与上游的 2078da4 不同。Ubuntu 20.04 容器已通过 2 worker 的 C/C++ 测试和 12 worker 的 24 TU 模拟 AArch64 QNX 目标测试。尚未在真实 QNX SDK 工程验证，请先在独立目录试跑。
