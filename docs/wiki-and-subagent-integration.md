# Wiki 层与代码调查 Subagent 集成指南

本服务定位于你们整体 AI 研发体系中的 **代码事实真相层（L1 检索与调用图 + L2 SCIP 符号索引）**，专门承接 **Wiki / 知识文档层** 与 **主 Agent** 下发的精确代码核实、调用链追踪与多分支查询请求。

---

## 一、Wiki 层与 Code MCP 层的职责划分

| 层级 | 核心职责 | 事实来源 |
| :--- | :--- | :--- |
| **Wiki / 知识层**（独立上层） | 业务概念、系统架构、领域术语、模块归属（解决“哪个仓库负责退款重试？”） | 架构文档、业务知识库、服务元数据 |
| **Code MCP 层**（本服务） | 精确查源码、跨库查调用关系、多分支差异核对、Git 提交追溯（解决“代码现在到底怎么写的？”） | 多分支 Git 仓库 + Zoekt + 调用图 + SCIP |

### 两层对齐的两个核心契约
1. **统一 `repo_id` 命名**：两层使用完全一致的规范仓库标识（如 `trade/order-service`），Wiki 层查到目标仓库后可直接原样传给 Code MCP。
2. **带分支与 Commit 的引用锚点**：`search_code`、`get_call_graph`、`read_file` 统一返回 `repo@branch(sha):path#Lstart-Lend`。Wiki 层可将文档记录的 `sha` 与 `list_repos` / `list_branches` 返回的当前分支 `headSha` 对比，自动识别文档过期。

---

## 二、杜绝“混淆代理（Confused Deputy）”越权漏洞

当 **Wiki Agent** 或 **代码调查 Subagent** 代表某个员工调用 `POST /mcp` 时，必须遵守以下安全红线：

- **严禁**给上层 Agent 配置一个共享的高权限 Service Token 去调 Code MCP（否则低权限员工提问时会套出高密级仓库源码）。
- **必须**在每次调用中**透传当前提问终端用户的 Bearer Token**（GitLab / GitHub OAuth Token 或通过 OAuth On-Behalf-Of 换取的受限令牌）：

```ts
// 示例：从 Wiki 平台或 Subagent 编排层透传终端用户身份调用 Code MCP
async function callCodeMcpAsUser(
  userBearerToken: string,
  toolName: string,
  args: Record<string, unknown>
) {
  const res = await fetch("https://code-mcp.internal.example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${userBearerToken}`,
      "X-Git-Provider": "gitlab",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  return res.json();
}
```

- **Subagent 缓存隔离原则**：切勿在不同用户之间共享私有仓库的问答缓存；如需缓存，缓存键至少应包含 `(userId, repoShas, branch, question)`，或仅对公开库启用共享缓存。

---

## 三、推荐的通用代码调查 Subagent 模式

不要按 50 个仓库维护 50 个静态 Agent，只需维护 **1 个通用的 `CodeExplorer` Subagent**，仅在遇到跨文件/跨库深度调用链追踪时按需派发，将大量翻看源码的中间过程隔离在子上下文中：

- **输入**：`{ repos: string[], branch?: string, question: string, userToken: string }`
- **推荐工具调用顺序**：
  1. 用 `list_branches` / `get_repo_tree` / `search_code` 定位入口（如 `.proto`、Feign/Dubbo 接口、C++ 头文件）。
  2. 用 `get_call_graph`（查某分支的 `callers` / `callees`）和 `find_symbol`（有 SCIP 优先走编译期精准定义与引用）顺着调用链展开。
  3. 用 `get_file_symbols` 先看类与方法骨架，再调用 `read_file` 精确读取关键行段。
- **输出**：精炼结论 + 带分支和 Commit 的精确源码引用列表（`repo@branch(sha):path#Lstart-Lend`），返回给主 Agent 或 Wiki 层，保持主上下文干净。
