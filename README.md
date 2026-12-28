# multi-repo-code-mcp

面向 **50+ Java / C++（及多语言）代码仓库** 的生产级 **TypeScript 远程 MCP Server（Streamable HTTP）**，内置 **GitLab / GitHub 权限控制**、**Zoekt 权限与分支查询下推**、**L2 编译器级 SCIP 符号索引**、**多分支代码知识与调用关系图**，以及**开箱即用的 Web 管理台（`/admin`）**。

---

## 核心特性

- **单服务统一托管多仓库（不限 IDE / Agent 平台）**
  - 基于标准 MCP Streamable HTTP（`POST /mcp`），只暴露 **9 个精简工具**（`list_repos`、`list_branches`、`get_repo_tree`、`search_code`、`get_file_symbols`、`find_symbol`、`get_call_graph`、`read_file`、`git_log`），通过 `repo` / `repos[]` 和 `branch` 参数动态路由，避免工具数量爆炸。
  - 无状态请求级隔离，可无缝对接 Cursor、VS Code、Antigravity、Claude Code 以及企业自研 Wiki / Agent 编排平台。

- **内置 Web 管理台（`/admin`，零外部 CDN，内网离线可用）**
  - 支持**手动录入 / 编辑 / 删除仓库**、配置默认分支与重点追踪分支规则（如 `main, develop, release/*`）、填写 Wiki 链接，修改后**立即热生效（免重启）**。
  - 直观展示每个仓库的**当前状态、分支总数与各分支详情（Commit SHA、文件数、符号数、调用边数、最近刷新时间）**，并通过 SSE（`GET /admin/api/events`）实时推送**知识与调用关系刷新进度条与任务日志**。
  - 支持在页面右上角直接调整**定时刷新周期（分钟）**并热生效，也可一键触发单库/全库增量或强制刷新，并查看最近 MCP 权限审计日志。

- **多分支一等公民 & 代码调用关系定时刷新**
  - 后台定时/手动/Webhook 触发刷新流水线：多分支 `git fetch` → 按 `(repo, branch)` 增量构建代码符号与调用关系图（Commit 未变更分支自动跳过）。
  - 查非默认分支源码、目录树、符号大纲、搜索代码和提交历史时，直接读取 Git 对象库（`git show` / `git ls-tree` / `git grep`），**无需为 50 个库 × N 个分支平铺多份工作区**；Zoekt 搜索同步下推分支条件 `b:^<branch>$`。
  - 所有源码与调用图返回均统一附带 `repo@branch(sha):path#Lstart-Lend` 引用锚点，便于与外部 Wiki 层做版本对齐与过期检测。

- **GitLab + GitHub 企业级权限隔离与纵深防御**
  - **建索引与查权限解耦**：服务端使用只读 Deploy Token 通过临时 Git 环境变量（`GIT_CONFIG_COUNT` + `http.extraHeader`）同步代码，**凭证绝不落盘到 `.git/config`**；每次 MCP 请求携带终端用户自己的 `Authorization: Bearer <token>` 动态校验权限。
  - **GitLab 外部用户隔离**：自动识别 GitLab `external: true` 外部协作者，不向其开放 `internal` 仓库。
  - **搜索引擎权限下推**：`search_code` 将授权仓库集合直接下推到 Zoekt（`r:^(repo1|repo2)$`），并将用户正则安全包裹在 `c:/.../` 内，杜绝查询注入与跨权检索。
  - **全链路安全防护**：仓库 ID/路径穿越与软链逃逸拦截、敏感文件全局黑名单（`.git/`、`.env*`、`*.pem`、`*.key`、`*secret*` 等）、按用户滑动窗口限流（`RATE_LIMIT_RPM`）、常时比较（`timingSafeEqual`）管理令牌校验与结构化 JSON 审计日志。

- **Java / C++ 专属优化 + L2 SCIP 离线精准索引**
  - 目录树自动过滤 `target/`、`build/`、`third_party/`、`vendor/` 等构建目录，并对 Java 连续单层包路径（如 `src/main/java/com/acme/order/`）做折叠压缩。
  - 零编译提取 Java / C++ / `.proto` 符号大纲，查看 C++ 头文件/源文件时自动提示同分支配对文件（`.h`/`.hpp` ↔ `.cpp`/`.cc`）。
  - 内置零原生依赖 `.scip` 二进制解析器，支持各仓库 CI 通过 `scip-java` / `scip-clang` 生成并上传至 `POST /admin/scip/upload`；`find_symbol` 优先走编译期精准 SCIP 索引，未接入仓库平滑降级到 L1 搜索。

---

## 快速开始（本地运行）

```bash
cp .env.example .env
cp config/repos.example.json config/repos.json
cp config/static-tokens.example.json config/static-tokens.json

npm install
npm run sync   # 可选：拉取 config/repos.json 中配置的远端仓库
npm run dev    # 启动服务：MCP 位于 http://localhost:3100/mcp，管理台位于 http://localhost:3100/admin
```

启动后打开浏览器访问 `http://localhost:3100/admin` 即可手动录入仓库、查看各仓库分支与刷新进展。

---

## 生产部署（纯 Node.js 原生部署，无需 Docker）

服务为有状态常驻 Node.js 进程（需在磁盘持久化 50+ Git 仓库与分支调用图），推荐直接部署在普通内网 Linux / Windows 服务器上，**零容器依赖**：

### 1. 环境准备
- **Node.js 20+**（推荐 Node.js 22 LTS）
- **Git 2.31+**（用于多分支同步与 `GIT_CONFIG_COUNT` 无落盘鉴权）
- **ripgrep (`rg`)**（可选，推荐安装以获得极速本地搜索；未安装时会自动回退到纯 Node 遍历）
- **Zoekt 单二进制**（可选，50+ 大仓库推荐直接用 `go install` 或预编译二进制运行 `zoekt-webserver` 与 `zoekt-git-index`；未运行 Zoekt 时 `SEARCH_BACKEND=auto` 会自动无缝降级为本地 `rg` / `git grep`）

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

### 3. 进程守护启动（任选 PM2 或 systemd）

**方式 A：PM2 启动（跨平台，最省事）**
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

### 4. 初始化仓库与 Webhook
- 打开浏览器访问 `http://<服务器IP>:3100/admin`，输入 `ADMIN_TOKEN` 后可手动录入仓库、点击「全量增量刷新」或在右上角设置定时刷新周期（如 `30` 分钟）。
- 如需按 GitLab Group / GitHub Org 批量导入后再同步，可执行：

```bash
npm run discover
npm run sync
```

- 建议将 GitLab / GitHub 的 Push 与成员变更 Webhook 指向 `POST /webhooks/git`（携带 `X-Webhook-Secret` 或 `X-Gitlab-Token`），实现代码推送自动增量刷新与成员权限变更即时失效缓存。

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

- `X-Git-Provider` 可选（`gitlab` | `github` | `static`）；省略时按 `AUTH_PROVIDERS` 顺序依次认证，并按 Token SHA-256 缓存权限集合（默认 5 分钟）。
- **与 Wiki 层 / Subagent 对接原则**：严禁在 Agent 层写死高权限服务账号 Token，必须透传当前提问终端用户的 Bearer Token，详见 [docs/wiki-and-subagent-integration.md](docs/wiki-and-subagent-integration.md)。
- **OAuth 2.1 自动发现**：在 `.env` 配置 `OAUTH_AUTHORIZATION_SERVER` 与 `PUBLIC_BASE_URL` 后，服务会自动发布 `GET /.well-known/oauth-protected-resource`（RFC 9728）。

---

## MCP 工具一览（9 个）

| 工具名 | 作用 | 支持 `branch` |
| :--- | :--- | :---: |
| `list_repos` | 列出当前用户有权访问的仓库、分支数、追踪分支、Commit SHA、SCIP 与刷新状态 | 返回多分支摘要 |
| `list_branches` | 查看指定仓库所有可用分支及各分支知识索引状态（文件/符号/调用边数） | 返回分支明细 |
| `get_repo_tree` | 获取紧凑目录骨架（过滤构建噪声目录、压缩 Java 连续空包路径） | 是 |
| `search_code` | 跨授权仓库搜索代码（Zoekt 权限与分支下推 / 本地 `rg` 与 `git grep`） | 是 |
| `get_file_symbols` | 提取文件类/接口/结构体/方法/函数大纲与行号（含 C++ 配对 `.h`/`.cpp` 提示） | 是 |
| `find_symbol` | 查找符号定义或引用（默认分支优先走 SCIP L2，其余自动降级到 L1 搜索） | 是 |
| `get_call_graph` | 按分支查询类/方法/函数的调用方（`callers`）、被调方（`callees`）与文件依赖 | 是 |
| `read_file` | 按行范围安全读取源码切片，返回 `repo@branch(sha):path#Lstart-Lend` 引用 | 是 |
| `git_log` | 查看指定仓库或文件路径在指定分支上的最近 Git 提交历史 | 是 |

---

## HTTP 接口一览

| 路径 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/mcp` | `POST` | 无状态 Streamable HTTP MCP JSON-RPC 入口（Bearer 鉴权 + 按用户限流） |
| `/admin` | `GET` | 内置 Web 管理台（手动录入仓库、多分支状态、SSE 实时刷新进度条） |
| `/admin/api/overview` | `GET` | 管理台聚合数据（仓库、分支明细、刷新任务、调度配置、审计日志） |
| `/admin/api/events` | `GET` | SSE 实时事件流，推送刷新进度与仓库变更 |
| `/admin/api/repos` | `POST/PUT/DELETE` | 手动录入、编辑、删除仓库配置并立即热生效 |
| `/admin/api/refresh` | `POST` | 手动触发单库或全库多分支知识与调用关系刷新（加 `?wait=true` 可同步等待） |
| `/admin/api/scheduler` | `PUT` | 在线热更新定时刷新周期（`intervalMinutes`） |
| `/admin/scip/upload` | `POST` | 接收 CI 上传的二进制 `.scip` 索引（`?repo=<id>&sha=<sha>`，`X-Admin-Token`） |
| `/admin/reload` | `POST` | 从磁盘热重载 `config/repos.json` 并清空权限缓存 |
| `/webhooks/git` | `POST` | 接收 GitLab/GitHub Webhook，失效权限缓存并触发对应仓库刷新 |
| `/healthz` | `GET` | 健康检查与仓库/分支/SCIP/任务计数 |
| `/metrics` | `GET` | Prometheus 指标暴露（`code_mcp_*`） |
| `/.well-known/oauth-protected-resource` | `GET` | RFC 9728 OAuth 2.1 受保护资源元数据 |

---

## 常用命令

```bash
npm run dev         # 本地热更新开发运行
npm run typecheck   # TypeScript 类型检查
npm run build       # 编译输出到 dist/
npm test            # 运行全部单元测试与端到端安全/多分支/管理台测试
npm run discover    # 按 GITLAB_GROUPS / GITHUB_ORGS 批量发现仓库并合并到 repos.json
npm run sync        # 同步 config/repos.json 中所有远端仓库的多分支代码
npm run scip:import -- --repo trade/order-service --file index.scip --sha abc1234
```

更多集成与 CI 接入方式请查看：
- Wiki 层与代码调查 Subagent 集成指南：[docs/wiki-and-subagent-integration.md](docs/wiki-and-subagent-integration.md)
- GitLab CI SCIP 索引上传模板（Java / C++）：[ci/gitlab-ci-scip.yml](ci/gitlab-ci-scip.yml)
- GitHub Actions SCIP 索引上传模板（Java / C++）：[ci/github-actions-scip.yml](ci/github-actions-scip.yml)
