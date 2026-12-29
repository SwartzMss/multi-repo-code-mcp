# multi-repo-code-mcp

面向 **50+ Java / C++（及多语言）代码仓库** 与 **50~100 人团队并发访问** 的生产级 **TypeScript 远程 MCP Server（Streamable HTTP）**，内置 **高并发非阻塞底座**、**SQLite WAL 多分支 L2 SCIP 与调用图存储**、**GitLab / GitHub 权限隔离与 Singleflight 鉴权**、**原生 Zoekt 权限与分支查询下推**，以及**纯白色极简 Web 管理台（`/admin`）**。

---

## 核心特性

### 1. 高并发底座（Phase 1：支撑 50~100 人 + 多模块并发不卡顿）
- **在线主链路零同步阻塞**：`/mcp`、`/admin/api/overview` 与搜索链路全面改用异步 `execFileAsync` 与 30s TTL 缓存的仓库元数据/分支快照，彻底消除主事件循环中的 `execFileSync` 阻塞。
- **后台刷新隔离至 Worker 线程**：多分支 Git 解析与调用图构建自动调度至独立 Node `worker_threads`（`dist/sync/refreshWorker.js`），并通过 SQLite WAL 并发读写与 SSE 实时回传进度，**后台刷新 50 个仓库时线上 MCP 查询零抖动**。
- **鉴权 Singleflight 防缓存击穿**：当同一用户/多 Agent 并发发起 20 个工具调用且权限缓存刚好过期时，自动合并为 **1 次** 上游 GitLab/GitHub API 请求，避免触发限流并暴露 `code_mcp_auth_singleflight_coalesced_total` 指标。
- **不可变 `(repo, commitSha, path)` LRU 缓存**：针对 `read_file`、`get_repo_tree`、`get_file_symbols` 内置 64 MB 字节预算的 O(1) LRU 缓存；同一 Commit 下的高频源码读取直接内存命中（`<1ms`），且所有路径穿越与敏感文件校验均在缓存命中前强制执行。
- **原生零 Docker Zoekt 加速**：提供开箱即用的 [scripts/start-zoekt.sh](scripts/start-zoekt.sh)（Linux/macOS）与 [scripts/start-zoekt.ps1](scripts/start-zoekt.ps1)（Windows），直接运行单二进制 `zoekt-webserver` + `zoekt-git-index`，将 50+ 仓库搜索耗时从秒级压至 **10~30ms**。

### 2. L2 SCIP & 调用图 SQLite 生产化（Phase 2：50 库多分支精准索引不 OOM）
- **Node 22 原生内置 `node:sqlite`（WAL 模式，零原生 C++ 编译依赖）**：
  - `ScipIndexStore`（`data/scip/scip.sqlite`）与 `CallGraphStore`（`data/graphs/callgraph.sqlite`）全面由内存全量 JSON 迁移至 SQLite B-Tree 磁盘索引，50+ 仓库 × 多分支常驻内存可控、永不 OOM，且天然支持多读单写并发。
- **多分支 SCIP 存储**：支持按 `(repo_id, branch)` 独立存储与查询 SCIP 编译期精准索引（如同时维护 `main` 与 `release/2.0` 的 `.scip` 索引）。
- **跨库精确 Symbol 关联（`crossRepoSymbols`）**：基于 SCIP 全局唯一 `symbol_id`（如 Maven 包坐标、Protobuf/C++ 公共头符号），`find_symbol` 自动串联**跨仓库的定义处（`definedIn`）与调用方（`referencedIn`）**，并严格限制在当前用户有权限访问的仓库集合内。

### 3. 单服务统一托管 + 企业级权限纵深防御
- **仅暴露 9 个精简 MCP 工具**（`list_repos`、`list_branches`、`get_repo_tree`、`search_code`、`get_file_symbols`、`find_symbol`、`get_call_graph`、`read_file`、`git_log`），通过 `repo` / `repos[]` 和 `branch` 参数动态路由，无状态支持 Cursor、VS Code、Antigravity、Claude Code 及内部 Agent 平台。
- **内置白色主题 Web 管理台（`/admin`，零外部 CDN，内网离线可用）**：支持手动录入/编辑/删除仓库、查看各仓库分支详情与实时 SSE 刷新进度条、热生效免重启，并查看 MCP 权限审计日志。
- **建索引与查权限解耦**：服务端使用只读 Deploy Token 通过临时 `GIT_CONFIG_COUNT` + `http.extraHeader` 同步代码（凭证绝不落盘到 `.git/config`）；每次 MCP 请求动态校验终端用户自己的 Bearer Token，自动隔离 GitLab `external` 外部用户，Zoekt 查询严格下推 `r:^(...)$` 与 `c:/.../`，全链路拦截路径穿越、软链逃逸与 `.env`/私钥等敏感文件。

---

## 快速开始（本地运行）

> 环境要求：**Node.js 22+**（内置 `node:sqlite`，无需编译任何原生插件）

```bash
cp .env.example .env
cp config/repos.example.json config/repos.json
cp config/static-tokens.example.json config/static-tokens.json

npm install
npm run build
node dist/index.js   # MCP 位于 http://localhost:3100/mcp，管理台位于 http://localhost:3100/admin
```

启动后打开浏览器访问 `http://localhost:3100/admin` 即可手动录入仓库、查看各仓库多分支状态与实时刷新进度。

---

## 生产部署（纯 Node.js 原生部署，无需 Docker）

服务为有状态常驻 Node.js 进程（持久化 50+ Git 仓库与 SQLite WAL 索引），推荐直接部署在普通内网 Linux / Windows 服务器上，**零容器依赖**：

### 1. 环境准备
- **Node.js 22 LTS+**（内置 `node:sqlite`）
- **Git 2.31+**（用于多分支同步与 `GIT_CONFIG_COUNT` 无落盘鉴权）
- **ripgrep (`rg`)**（可选，未启用 Zoekt 时的极速本地搜索后端）
- **Zoekt 单二进制**（50+ 仓库并发强烈推荐，纯原生二进制运行，无需 Docker）

### 2. 安装与构建

```bash
git clone https://github.com/SwartzMss/multi-repo-code-mcp.git
cd multi-repo-code-mcp
npm ci
npm run build

cp .env.example .env
cp config/repos.example.json config/repos.json
# 编辑 .env，填入 GITLAB_URL、GITLAB_DEPLOY_TOKEN、ADMIN_TOKEN 等配置
```

### 3. 启动原生 Zoekt（可选，50+ 仓库高并发推荐）

```bash
# 安装单二进制（仅需一次）
go install github.com/sourcegraph/zoekt/cmd/zoekt-git-index@latest
go install github.com/sourcegraph/zoekt/cmd/zoekt-webserver@latest

# Linux / macOS 启动（自动全量建索引 + 后台定时增量更新 + 启动 HTTP 服务）
bash scripts/start-zoekt.sh

# Windows PowerShell 启动
pwsh -File scripts/start-zoekt.ps1
```

随后在 `.env` 中配置 `SEARCH_BACKEND=auto` 与 `ZOEKT_URL=http://127.0.0.1:6070`，服务将自动优先走 Zoekt（权限下推 `r:^(...)$` + 分支下推 `b:^...$`），Zoekt 不可用时平滑降级到本地 `rg` / `git grep`。

### 4. 进程守护启动（任选 PM2 或 systemd）

**方式 A：PM2 启动（跨平台）**
```bash
npm i -g pm2
pm2 start dist/index.js --name multi-repo-code-mcp
pm2 save
```

**方式 B：Linux systemd 服务**
```ini
# /etc/systemd/system/multi-repo-code-mcp.service
[Unit]
Description=Multi-Repo Code MCP Server
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/multi-repo-code-mcp
ExecStart=/usr/bin/node /opt/multi-repo-code-mcp/dist/index.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now multi-repo-code-mcp
```

---

## 接入任意 IDE 或内部 Agent 平台

任何支持 **Streamable HTTP** 与自定义请求头的 MCP 客户端均可直接接入：

```json
{
  "mcpServers": {
    "company-code": {
      "url": "https://code-mcp.internal.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <你的 GitLab 或 GitHub 只读 Token>",
        "X-Git-Provider": "gitlab"
      }
    }
  }
}
```

- `X-Git-Provider` 可选（`gitlab` | `github` | `static`）；省略时按 `AUTH_PROVIDERS` 顺序依次认证，按 Token SHA-256 缓存权限集合（默认 5 分钟），并发请求通过 Singleflight 自动去重。
- **与 Wiki 层 / Subagent 对接原则**：严禁在 Agent 层写死高权限服务账号 Token，必须透传当前提问终端用户的 Bearer Token，详见 [docs/wiki-and-subagent-integration.md](docs/wiki-and-subagent-integration.md)。
- **OAuth 2.1 自动发现**：在 `.env` 配置 `OAUTH_AUTHORIZATION_SERVER` 与 `PUBLIC_BASE_URL` 后，服务自动发布 `GET /.well-known/oauth-protected-resource`（RFC 9728）。

---

## MCP 工具一览（9 个）

| 工具名 | 作用 | 支持 `branch` |
| :--- | :--- | :---: |
| `list_repos` | 列出当前用户有权访问的仓库、分支数、追踪分支、Commit SHA、SCIP 与刷新状态 | 返回多分支摘要 |
| `list_branches` | 查看指定仓库所有可用分支及各分支知识索引与 SCIP 状态（文件/符号/调用边数） | 返回分支明细 |
| `get_repo_tree` | 获取紧凑目录骨架（过滤构建噪声目录、压缩 Java 连续空包路径，LRU 缓存） | 是 |
| `search_code` | 跨授权仓库搜索代码（Zoekt 权限与分支下推 / 异步本地 `rg` 与 `git grep`） | 是 |
| `get_file_symbols` | 提取文件类/接口/结构体/方法/函数大纲与行号（含 C++ 配对文件提示，LRU 缓存） | 是 |
| `find_symbol` | 查找符号定义或引用（SQLite 多分支 SCIP L2 + `crossRepoSymbols` 跨库关联，未覆盖仓库自动降级 L1） | 是 |
| `get_call_graph` | 按分支查询类/方法/函数的调用方（`callers`）、被调方（`callees`）与文件依赖 | 是 |
| `read_file` | 按行范围安全读取源码切片，LRU 缓存，返回 `repo@branch(sha):path#Lstart-Lend` 引用 | 是 |
| `git_log` | 查看指定仓库或文件路径在指定分支上的最近 Git 提交历史 | 是 |

---

## HTTP 接口一览

| 路径 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/mcp` | `POST` | 无状态 Streamable HTTP MCP JSON-RPC 入口（Singleflight 鉴权 + 按用户限流） |
| `/admin` | `GET` | 内置白色主题 Web 管理台（手动录入仓库、多分支状态、SSE 实时刷新进度条） |
| `/admin/api/overview` | `GET` | 管理台聚合数据（全异步无阻塞，含仓库、分支明细、SCIP 状态、审计日志） |
| `/admin/api/events` | `GET` | SSE 实时事件流，推送 Worker 线程刷新进度与仓库变更 |
| `/admin/api/repos` | `POST/PUT/DELETE` | 手动录入、编辑、删除仓库配置并立即热生效 |
| `/admin/api/refresh` | `POST` | 手动触发单库或全库多分支 Worker 刷新（加 `?wait=true` 可同步等待） |
| `/admin/api/scheduler` | `PUT` | 在线热更新定时刷新周期（`intervalMinutes`） |
| `/admin/scip/upload` | `POST` | 接收 CI 上传的多分支 `.scip` 索引（`?repo=<id>&branch=<branch>&sha=<sha>`，`X-Admin-Token`） |
| `/admin/reload` | `POST` | 从磁盘热重载 `config/repos.json` 并清空权限与内容缓存 |
| `/webhooks/git` | `POST` | 接收 GitLab/GitHub Webhook，失效权限与元数据缓存并触发对应仓库刷新 |
| `/healthz` | `GET` | 健康检查（仓库/分支/SCIP/任务数、Singleflight 合并数、LRU 缓存统计） |
| `/metrics` | `GET` | Prometheus 指标暴露（含 `code_mcp_auth_singleflight_coalesced_total`、`code_mcp_lru_cache_*`） |
| `/.well-known/oauth-protected-resource` | `GET` | RFC 9728 OAuth 2.1 受保护资源元数据 |

---

## 常用命令

```bash
npm run dev         # 本地热更新开发运行
npm run typecheck   # TypeScript 类型检查
npm run build       # 编译输出到 dist/（包含独立 Worker 线程 dist/sync/refreshWorker.js）
npm test            # 运行全部单元测试与端到端并发/SQLite/安全/多分支/管理台测试
npm run discover    # 按 GITLAB_GROUPS / GITHUB_ORGS 批量发现仓库并合并到 repos.json
npm run sync        # 同步 config/repos.json 中所有远端仓库的多分支代码
npm run scip:import -- --repo trade/order-service --branch main --file index.scip --sha abc1234
```

更多集成与 CI 接入方式请查看：
- Wiki 层与代码调查 Subagent 集成指南：[docs/wiki-and-subagent-integration.md](docs/wiki-and-subagent-integration.md)
- GitLab CI 多分支 SCIP 索引上传模板（Java / C++）：[ci/gitlab-ci-scip.yml](ci/gitlab-ci-scip.yml)
- GitHub Actions 多分支 SCIP 索引上传模板（Java / C++）：[ci/github-actions-scip.yml](ci/github-actions-scip.yml)
- QNX / 交叉编译 C++ `compile_commands.json` 自动适配与 `scip-clang` 一键索引脚本：[scripts/qnx-scip-index.mjs](scripts/qnx-scip-index.mjs)
- 原生零 Docker Zoekt 启动脚本：[scripts/start-zoekt.sh](scripts/start-zoekt.sh) / [scripts/start-zoekt.ps1](scripts/start-zoekt.ps1)
