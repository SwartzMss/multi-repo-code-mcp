# Wiki Layer & Code Explorer Subagent Integration Guide

This repository is designed as the **Code Truth Layer (L1 + L2)** underneath your separate **Wiki / Knowledge Layer**.

## 1. Two-Layer Responsibility Split

| Layer | Responsibility | Source of Truth |
| :--- | :--- | :--- |
| **Wiki Layer** (external) | Domain terminology, system architecture, service ownership, "which repo handles refunds?" | Maintained docs + repo metadata |
| **Code MCP Layer** (this server) | Exact implementation lookup, cross-repo call tracing, Java/C++ symbol resolution, Git history | Synced Git repos + Zoekt + SCIP |

### Shared Contract Between Wiki & Code MCP
1. **Canonical `repo_id`**: Use the exact same `group/repo-name` ID in both layers (e.g. `trade/order-service`).
2. **Commit-pinned citations**: Every `search_code`, `find_symbol`, and `read_file` response returns `repo@sha:path#Lstart-Lend`. Your Wiki staleness checker can compare the Wiki's recorded SHA against `list_repos`'s `headSha`.

---

## 2. Preventing the "Confused Deputy" Security Leak

When your **Wiki Agent** or a **Code Explorer Subagent** calls `POST /mcp` on behalf of a human user:

- **NEVER** configure a single shared admin/service token on the agent.
- **ALWAYS** forward the **end-user's** Bearer token (GitLab/GitHub OAuth token or On-Behalf-Of delegated token) on every MCP call:

```ts
// Example: Forwarding end-user credentials from a Wiki / Subagent orchestrator
async function callCodeMcpAsUser(userBearerToken: string, toolName: string, args: Record<string, unknown>) {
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

- **Subagent caching rule**: Never cache Code Explorer answers globally across users; scope any answer cache by `(userId, repoShas, question)` or skip caching for private repositories.

---

## 3. Recommended Code Explorer Subagent Pattern

Instead of creating 50 per-repo agents, create **1 generic `CodeExplorer` subagent** invoked only for deep multi-file / cross-repo tracing:

- **Input**: `{ repos: string[], question: string, userToken: string }`
- **Recommended Tool Sequence**:
  1. `get_repo_tree` / `search_code` to locate entry points (`.proto`, Feign/Dubbo interfaces, C++ headers).
  2. `find_symbol` (automatically uses SCIP if available, falls back to Zoekt) to trace definitions and callers across repos.
  3. `get_file_symbols` to inspect class/method outlines before reading code.
  4. `read_file` on exact line ranges only.
- **Output**: Concise answer + list of `repo@sha:path#Lstart-Lend` citations returned to the parent agent so the parent context stays clean.
