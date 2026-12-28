#!/usr/bin/env bash
# 纯原生（零 Docker）启动 Zoekt 全文代码搜索引擎：
#   1. 扫描 REPOS_DIR 下所有 Git 仓库，调用 zoekt-git-index 构建多分支倒排索引
#   2. 启动 zoekt-webserver 监听 127.0.0.1:6070（或 ZOEKT_LISTEN）
#   3. 后台按 ZOEKT_INDEX_INTERVAL_SEC 周期增量重建索引
#
# 前置依赖（一次安装即可，无需 Docker）：
#   go install github.com/sourcegraph/zoekt/cmd/zoekt-git-index@latest
#   go install github.com/sourcegraph/zoekt/cmd/zoekt-webserver@latest

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPOS_DIR="${REPOS_DIR:-$ROOT_DIR/data/repos}"
INDEX_DIR="${ZOEKT_INDEX_DIR:-$ROOT_DIR/data/zoekt-index}"
LISTEN_ADDR="${ZOEKT_LISTEN:-127.0.0.1:6070}"
BRANCHES="${ZOEKT_BRANCHES:-HEAD,main,master,develop}"
INTERVAL_SEC="${ZOEKT_INDEX_INTERVAL_SEC:-300}"

for bin in zoekt-git-index zoekt-webserver; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "[zoekt] 未找到命令: $bin"
    echo "[zoekt] 请先安装 Go 1.22+ 后执行:"
    echo "  go install github.com/sourcegraph/zoekt/cmd/zoekt-git-index@latest"
    echo "  go install github.com/sourcegraph/zoekt/cmd/zoekt-webserver@latest"
    exit 1
  fi
done

mkdir -p "$REPOS_DIR" "$INDEX_DIR"

index_all_repos() {
  local count=0
  while IFS= read -r -d '' gitdir; do
    local repo_dir
    repo_dir="$(dirname "$gitdir")"
    local rel_id="${repo_dir#"$REPOS_DIR"/}"
    # 确保 Zoekt 中的仓库名与 config/repos.json 的 repo id 完全一致（用于 r:^(...)$ 权限下推）
    zoekt-git-index \
      -index "$INDEX_DIR" \
      -name "$rel_id" \
      -branches "$BRANCHES" \
      "$repo_dir" >/dev/null 2>&1 || echo "[zoekt] 索引失败（已跳过）: $rel_id"
    count=$((count + 1))
  done < <(find "$REPOS_DIR" -maxdepth 4 -type d -name ".git" -print0)
  echo "[zoekt] $(date '+%H:%M:%S') 完成 ${count} 个仓库的多分支索引 (index=${INDEX_DIR})"
}

echo "[zoekt] 首次构建索引: REPOS_DIR=${REPOS_DIR} -> INDEX_DIR=${INDEX_DIR}"
index_all_repos

# 后台定时增量更新索引
(
  while true; do
    sleep "$INTERVAL_SEC"
    index_all_repos
  done
) &
INDEXER_PID=$!

cleanup() {
  echo "[zoekt] 正在停止后台索引循环 (PID=${INDEXER_PID})..."
  kill "$INDEXER_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "[zoekt] 启动 zoekt-webserver: http://${LISTEN_ADDR}"
echo "[zoekt] 请在 .env 中设置 ZOEKT_URL=http://${LISTEN_ADDR} 与 SEARCH_BACKEND=auto（或 zoekt）"
exec zoekt-webserver -index "$INDEX_DIR" -listen "$LISTEN_ADDR" -rpc
