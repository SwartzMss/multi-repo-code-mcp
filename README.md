# multi-repo-code-mcp

面向 **50+ C++ / Java 多仓库代码库** 与 **50~100 人研发团队并发访问** 的纯 Node.js（零 Docker、零 Python、零前端构建）远程 **MCP Server（Streamable HTTP）**，集成 **GitLab 1:1 实时权限隔离**、**SQLite WAL 多分支多平台 SCIP L2 精准符号图谱**、**远端 Linux 编译机一键构建与 SCIP 索引**、**零依赖内网 SMTP 告警** 与 **研发自助 Web 服务台**。

---

## 核心特性

### 1. 高并发非阻塞底座（纯 Node.js 22+ / SQLite WAL）
- **在线链路全异步**：`/mcp`、门户搜索与大盘统计全部使用异步 `execFileAsync` 与 30s TTL 元数据快照，避免阻塞主事件循环。
- **Worker 线程隔离解析**：多分支代码知识与调用图构建自动调度至独立 `worker_threads`（`dist/sync/refreshWorker.js`），并带 15 分钟超时保护。
- **鉴权 Singleflight + 缓存**：同一用户的并发 MCP 请求自动合并上游 GitLab API 鉴权，并内置 64 MB 不可变 Commit 源码 LRU 缓存。
- **可选原生 Zoekt 加速**：默认使用本地 `ripgrep`/`git grep` 零配置即用；仓库规模较大时可启动原生单二进制 `zoekt-webserver`（[scripts/start-zoekt.sh](scripts/start-zoekt.sh) / [scripts/start-zoekt.ps1](scripts/start-zoekt.ps1)）将全文检索压至 10~30ms。

### 2. SQLite WAL 多分支、多平台 SCIP L2 精准知识库
- 使用 Node 22 原生内置 `node:sqlite`（WAL 模式，无需编译 C++ 原生插件），按 `(repo_id, branch, variant)` 存储编译期精确符号、引用与调用图。
- **跨平台编译差异矩阵（`platformMatrix`）**：同一符号直观展示在哪些目标平台已编译、在哪些平台被 `#ifdef` / 构建配置排除。
- **跨库精确关联（`crossRepoSymbols`）**：基于全局 SCIP `symbol_id` 自动关联跨仓库的定义与引用，并严格限制在当前用户有权限的仓库范围内。

### 3. 远端 Linux 编译机一键构建 & SCIP 索引（远端零 Node 依赖）
- 通过 SSH / SFTP 连接内网 Linux 编译机，**远端编译机无需安装 Node.js**：本机 MCP 下载并转换 `compile_commands.json`（自动探测交叉编译器系统头路径与内置宏），再直接驱动远端 `scip-clang` 生成索引并回传 SQLite 入库。
- **内置 `scip-clang` 自动分发**：仓库自带 `tools/bin/scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz`，首次执行自动经 SFTP 上传解压。
- **支持两种构建模式**：
  - **全量源码构建组**：1 次全量构建，批量遍历所有勾选子模块并容错入库；
  - **模块独立编译**：自动托管工作区目录、自动定位 `compile_commands.json`，支持跳过构建重跑 SCIP、抽样试跑、实时日志、失败文件/缺失头文件摘要与运行中任务中止。
- **多 PAT Git 拉取凭据池**：AES-256-GCM 加密存储多个只读 GitLab PAT，录入仓库、分支检测、本机同步、远端克隆与嵌套 `git submodule` 自动探测匹配，密钥绝不写入 `.git/config`。
- **平台管理**：自定义芯片/平台名称与别名（`alias`），支持分别配置默认模块构建命令与默认全量构建命令，执行时自动注入 `$PLATFORM_ALIAS` / `$PLATFORM_NAME`。

### 4. 内置研发服务台与管理台（零外部 CDN，内网离线可用）
- **游客免登只读视图**：总览大盘、仓库与分支、交互式代码知识图谱（L2/L1 切换）、跨库代码与符号搜索（含跨平台差异视图与源码片段）、MCP 自助接入指南与 Token 权限自测。
- **管理员控制台**（HttpOnly HMAC Cookie 登录）：调度与构建策略、远端编译机、Git 拉取凭据、平台管理、邮件通知（原生零依赖 SMTP 客户端，默认适配内网 25 端口无鉴权中继，支持失败告警 30 分钟防风暴冷却）、MCP 权限审计。

---

## 快速开始

> 环境要求：**Node.js 22+**、**Git**（可选安装 `rg` ripgrep）

```bash
cp .env.example .env
cp config/repos.example.json config/repos.json
cp config/static-tokens.example.json config/static-tokens.json

npm install
npm run build
node dist/index.js
```

启动后访问：
- Web 研发服务台 / 管理台：`http://localhost:8071/`
- Streamable HTTP MCP 入口：`http://localhost:8071/mcp`

---

## 接入 IDE 或 Agent 客户端

在任意支持 Streamable HTTP 的 MCP 客户端中配置（直接填写你在 GitLab 生成的只读 Personal Access Token，需勾选 `read_api`）：

```json
{
  "mcpServers": {
    "company-code": {
      "url": "http://localhost:8071/mcp",
      "headers": {
        "Authorization": "Bearer <你的 GitLab Personal Access Token>"
      }
    }
  }
}
```

- 与 Wiki / Subagent 对接原则见 [docs/wiki-and-subagent-integration.md](docs/wiki-and-subagent-integration.md)。

---

## MCP 工具一览（12 个）

| 工具名 | 作用 | 支持 `branch` |
| :--- | :--- | :---: |
| `list_repos` | 列出当前用户有权访问的仓库、追踪分支、Commit SHA、SCIP 与刷新状态 | 返回多分支摘要 |
| `list_branches` | 查看指定仓库可用分支及各分支知识索引与 SCIP 平台变体状态 | 返回分支明细 |
| `get_repo_tree` | 获取紧凑目录骨架（过滤构建噪声目录、LRU 缓存） | 是 |
| `search_code` | 跨授权仓库搜索代码（Zoekt 权限下推或本地 `rg` / `git grep`） | 是 |
| `get_file_symbols` | 提取文件类/结构体/函数大纲与行号（含 C++ 配对文件提示） | 是 |
| `find_symbol` | 查找符号定义或引用（SCIP L2 + `platformMatrix` 跨平台差异 + `crossRepoSymbols` 跨库关联） | 是 |
| `get_call_graph` | 按分支与平台查询符号调用方（`callers`）、被调方（`callees`）与文件依赖 | 是 |
| `read_file` | 按行范围安全读取源码切片，阻断路径穿越与敏感文件，返回精确行号引用 | 是 |
| `git_log` | 查看仓库或文件在指定分支上的最近提交历史 | 是 |
| `git_blame` | 按分支与行号范围查询每行代码的提交 SHA、作者与变更说明 | 是 |
| `git_diff` | 对比任意两个分支或提交（或最近一次提交）的变更文件与补丁（敏感文件自动脱敏） | 是 |
| `get_build_deps` | 查询 CMake `deps.dot` 构建目标依赖（可执行程序、动静态库、PUBLIC/PRIVATE/INTERFACE 链接、传递影响面与跨平台差异） | 是 |

---

## 目录结构

```text
src/
  auth/       管理员会话 Cookie、GitLab/静态鉴权服务（Singleflight）、SQLite 审计日志
  cache/      64 MB 字节预算 LRU 源码内容缓存
  code/       仓库注册表、路径安全守卫、Git 对象与 blame/diff、AST 调用图与 SCIP L2 SQLite 存储
  http/       Express 应用装配与 routes/（portal / repo / remote / settings / mcp）
  mcp/        11 个只读 MCP 工具注册与权限校验
  notify/     零依赖原生 SMTP 客户端与失败告警冷却服务
  providers/  GitLab 鉴权提供方与静态 Token 提供方
  remote/     SSH2/SFTP 传输、compdb 本机改写、Clang 诊断解析、scip-clang 分发与远程构建编排
  search/     Zoekt 与本地 rg/git grep 检索后端
  storage/    SQLite WAL、AES-256-GCM 加密封装、原子 JSON 配置存储（凭据/平台/调度/邮件）
  sync/       Git 多分支浅克隆同步、多 PAT 自动探测与 Worker 线程后台刷新
public/       纯静态零构建 Web 服务台（index.html、styles.css、按 Tab 拆分的 js/）
tests/        Vitest 单元与端到端测试（权限隔离、SQLite WAL、远端 SCIP、SMTP 告警、安全回归）
```

---

## 常用命令

```bash
npm run dev         # 开发模式（热重载）
npm run typecheck   # TypeScript 类型检查
npm run build       # 编译输出到 dist/
npm start           # 启动生产服务
npm run sync        # 手动同步 config/repos.json 中的仓库
npm test            # 运行全部测试套件
```
