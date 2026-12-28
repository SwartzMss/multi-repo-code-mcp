# multi-repo-code-mcp

A production-ready **TypeScript Remote MCP Server (Streamable HTTP)** for querying and navigating **50+ Java / C++ (and polyglot) repositories** with **GitLab + GitHub ACL enforcement**, **Zoekt permission pushdown**, and **IDE/Agent-agnostic connectivity**.

---

## Key Capabilities

- **Single Unified MCP Server for N Repos**: Exposes 9 focused tools (`list_repos`, `list_branches`, `get_repo_tree`, `search_code`, `get_file_symbols`, `find_symbol`, `get_call_graph`, `read_file`, `git_log`) routed by `repo` / `repos[]` and optional `branch` — avoids tool-schema explosion.
- **Built-In Admin Web Console (`/admin`)**: Manually onboard/edit/remove repos, configure tracked branch rules (`main`, `develop`, `release/*`), adjust scheduled refresh intervals live without restart, inspect per-repo branch counts/commit SHAs/symbol & call-edge counts, and monitor real-time refresh progress bars & logs via SSE.
- **Multi-Branch Code Knowledge & Call Graph Refresh**: Scheduled & manual pipelines sync all tracked branches and incrementally build per-branch call graphs (`callers` / `callees` / imports & includes), skipping unchanged branches automatically. Non-default branch reads (`read_file`, `get_repo_tree`, `get_file_symbols`, `search_code`) query Git objects directly without duplicating checkouts on disk.
- **IDE & Agent Agnostic (Streamable HTTP)**: Standard MCP Streamable HTTP (`POST /mcp`) works with Cursor, VS Code, Antigravity, Claude Code, and internal Wiki/Agent orchestrators.
- **Pluggable GitLab + GitHub Access Control**:
  - **Index/Sync** runs server-side with a read-only deploy token (`GITLAB_DEPLOY_TOKEN` / `GITHUB_DEPLOY_TOKEN`).
  - **Every request** carries the end-user's `Authorization: Bearer <token>` (GitLab OAuth/PAT, GitHub OAuth/PAT, or dev static token).
  - **Permission Pushdown**: `search_code` injects `r:^(authorized-repo-1|authorized-repo-2)$` directly into Zoekt so unauthorized repositories are never searched or leaked.
  - **Defense-in-Depth**: Uniform `Repository not found or access denied` errors (no existence enumeration), strict path-traversal & symlink guard, sensitive-file blocklist (`.env`, `*.pem`, `*.key`, `*secret*`, `.git/`), and structured JSON audit logs.
- **Auto-Discovery for 50+ Repos**: `npm run discover` queries GitLab Groups (`include_subgroups=true`) and/or GitHub Orgs and merges into `config/repos.json` while preserving manual `wikiUrl` and descriptions, plus `POST /admin/reload` for zero-downtime hot-reload.
- **L2 Compiler-Accurate SCIP Indexing (Java & C++)**: Native zero-dependency `.scip` binary decoder & persistent store. CI pipelines (`ci/gitlab-ci-scip.yml`, `ci/github-actions-scip.yml`) upload `scip-java` / `scip-clang` artifacts to `POST /admin/scip/upload`; `find_symbol` queries SCIP first and smoothly falls back to L1 Zoekt/local search for repos without SCIP.
- **Production Operations**: Per-user sliding-window rate limiter (`RATE_LIMIT_RPM`), Prometheus `/metrics`, structured JSON audit logs, and graceful shutdown.
- **Java & C++ Ergonomics**:
  - Compact directory trees (filters `target/`, `build/`, `third_party/`, `vendor/` and compresses single-child Java package chains like `src/main/java/com/acme/order/`).
  - Zero-compilation symbol outline extractor for Java, C/C++, and `.proto` files, plus automatic C++ header/source pairing (`.h`/`.hpp` ↔ `.cpp`/`.cc`).
  - Line-capped `read_file` with stable citations (`repo@sha:path#L10-L40`) for linking with an external Wiki layer.

---

## Quick Start (Local)

```bash
cp .env.example .env
cp config/repos.example.json config/repos.json
cp config/static-tokens.example.json config/static-tokens.json

npm install
npm run sync   # optional: clone/update remote repos from repos.json
npm run dev    # starts Streamable HTTP MCP server on http://localhost:3100/mcp
```

## Production Deployment (Docker Compose + Zoekt)

```bash
cp .env.example .env
cp config/repos.example.json config/repos.json
# Edit .env with your GITLAB_URL, GITLAB_DEPLOY_TOKEN (and/or GITHUB_DEPLOY_TOKEN)
docker compose up -d --build
```

Then run an initial sync (or enable `SYNC_INTERVAL_MINUTES=10` in `.env`, or wire GitLab/GitHub push & member-change webhooks to `POST /webhooks/git` with `X-Webhook-Secret`):

```bash
docker compose exec code-mcp node dist/sync/cli.js
```

---

## Connecting Any IDE or Agent Platform

Any MCP client that supports **Streamable HTTP** + custom headers can connect:

```json
{
  "mcpServers": {
    "company-code": {
      "url": "https://code-mcp.internal.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_GITLAB_OR_GITHUB_READ_ONLY_TOKEN>",
        "X-Git-Provider": "gitlab"
      }
    }
  }
}
```

- `X-Git-Provider` is optional (`gitlab` | `github` | `static`); if omitted, the server tries configured `AUTH_PROVIDERS` in order and caches the verified permission set (keyed by SHA-256 of the token) for `PERMISSION_CACHE_TTL_MS` (default 5 min).
- **Wiki / Subagent Integration Rule**: Always forward the **end-user's** Bearer token (or OAuth On-Behalf-Of token) rather than a shared admin service token to prevent Confused Deputy leaks.
- **OAuth 2.1 Discovery**: Set `OAUTH_AUTHORIZATION_SERVER` and `PUBLIC_BASE_URL` in `.env` to publish `GET /.well-known/oauth-protected-resource` (RFC 9728).

---

## Endpoints

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/mcp` | `POST` | Stateless Streamable HTTP MCP JSON-RPC endpoint (Bearer auth + per-user rate limit) |
| `/admin` | `GET` | Built-in Web Console (manual repo onboarding, branch counts, live SSE refresh progress) |
| `/admin/api/overview` | `GET` | Aggregated repos, per-branch knowledge snapshots, live jobs, scheduler & audit logs |
| `/admin/api/events` | `GET` | SSE stream pushing live refresh progress bars & job completion events |
| `/admin/api/repos` | `POST/PUT/DELETE` | Hot-applied manual repo onboarding, branch config edits, and deletion |
| `/admin/api/refresh` | `POST` | Trigger single-repo or full multi-branch knowledge & call-graph refresh |
| `/admin/api/scheduler` | `PUT` | Live-update scheduled refresh interval (`intervalMinutes`) without restart |
| `/healthz` | `GET` | Health & repo/SCIP/search backend status |
| `/metrics` | `GET` | Prometheus text exposition metrics (`code_mcp_*`) |
| `/.well-known/oauth-protected-resource` | `GET` | Optional RFC 9728 OAuth 2.1 metadata |
| `/webhooks/git` | `POST` | Invalidates permission cache and triggers repo sync (`X-Webhook-Secret`) |
| `/admin/scip/upload` | `POST` | Accepts raw `.scip` binary (`?repo=<id>&sha=<sha>`, `X-Admin-Token`) |
| `/admin/reload` | `POST` | Hot-reloads `config/repos.json` and invalidates permission cache (`X-Admin-Token`) |

## Scripts

```bash
npm run dev         # Run in watch mode
npm run typecheck   # TypeScript check
npm run build       # Compile to dist/
npm test            # Run Vitest unit + end-to-end HTTP MCP security & infra tests
npm run discover    # Auto-discover repos from GITLAB_GROUPS / GITHUB_ORGS into repos.json
npm run sync        # Clone/fetch all repos defined in config/repos.json
npm run scip:import -- --repo trade/order-service --file index.scip --sha abc1234
```

See [docs/wiki-and-subagent-integration.md](docs/wiki-and-subagent-integration.md) for Wiki layer & Code Explorer Subagent integration patterns, and [ci/gitlab-ci-scip.yml](ci/gitlab-ci-scip.yml) / [ci/github-actions-scip.yml](ci/github-actions-scip.yml) for CI SCIP upload templates.
