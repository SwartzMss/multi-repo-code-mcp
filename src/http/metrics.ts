/**
 * Zero-dependency Prometheus text exposition format metrics registry.
 */
export class MetricsRegistry {
  private readonly toolCalls = new Map<string, number>();
  private readonly toolDurationSum = new Map<string, number>();
  private readonly toolDurationCount = new Map<string, number>();
  private readonly authDecisions = new Map<string, number>();

  recordToolCall(tool: string, allowed: boolean, durationMs: number): void {
    const status = allowed ? "ok" : "denied_or_error";
    const key = `${tool}\0${status}`;
    this.toolCalls.set(key, (this.toolCalls.get(key) ?? 0) + 1);
    this.toolDurationSum.set(tool, (this.toolDurationSum.get(tool) ?? 0) + durationMs);
    this.toolDurationCount.set(tool, (this.toolDurationCount.get(tool) ?? 0) + 1);
  }

  recordAuth(provider: string, result: "ok" | "unauthorized" | "rate_limited"): void {
    const key = `${provider}\0${result}`;
    this.authDecisions.set(key, (this.authDecisions.get(key) ?? 0) + 1);
  }

  getSnapshot(): {
    toolCalls: Array<{ tool: string; ok: number; error: number; avgMs: number }>;
    authSummary: { ok: number; unauthorized: number; rateLimited: number };
  } {
    const byTool = new Map<string, { ok: number; error: number }>();
    for (const [key, value] of this.toolCalls.entries()) {
      const [tool, status] = key.split("\0");
      const entry = byTool.get(tool) ?? { ok: 0, error: 0 };
      if (status === "ok") entry.ok += value;
      else entry.error += value;
      byTool.set(tool, entry);
    }

    const toolCalls = [...byTool.entries()]
      .map(([tool, counts]) => {
        const cnt = this.toolDurationCount.get(tool) ?? 0;
        const sum = this.toolDurationSum.get(tool) ?? 0;
        return {
          tool,
          ok: counts.ok,
          error: counts.error,
          avgMs: cnt > 0 ? Math.round(sum / cnt) : 0,
        };
      })
      .sort((a, b) => b.ok + b.error - (a.ok + a.error));

    const authSummary = { ok: 0, unauthorized: 0, rateLimited: 0 };
    for (const [key, value] of this.authDecisions.entries()) {
      const [, result] = key.split("\0");
      if (result === "ok") authSummary.ok += value;
      else if (result === "unauthorized") authSummary.unauthorized += value;
      else if (result === "rate_limited") authSummary.rateLimited += value;
    }

    return { toolCalls, authSummary };
  }

  renderPrometheus(gauges: {
    configuredRepos: number;
    scipIndexedRepos: number;
    indexedBranches?: number;
    callGraphEdges?: number;
    authSingleflightCoalesced?: number;
    lruCacheEntries?: number;
    lruCacheHits?: number;
    lruCacheMisses?: number;
  }): string {
    const lines: string[] = [
      "# HELP code_mcp_repos_configured Total configured repositories",
      "# TYPE code_mcp_repos_configured gauge",
      `code_mcp_repos_configured ${gauges.configuredRepos}`,
      "# HELP code_mcp_scip_indexed_repos Repositories with L2 SCIP symbol index loaded",
      "# TYPE code_mcp_scip_indexed_repos gauge",
      `code_mcp_scip_indexed_repos ${gauges.scipIndexedRepos}`,
      "# HELP code_mcp_indexed_branches Total branches indexed in call-graph store",
      "# TYPE code_mcp_indexed_branches gauge",
      `code_mcp_indexed_branches ${gauges.indexedBranches ?? 0}`,
      "# HELP code_mcp_call_graph_edges Total call-graph edges across all indexed branches",
      "# TYPE code_mcp_call_graph_edges gauge",
      `code_mcp_call_graph_edges ${gauges.callGraphEdges ?? 0}`,
      "# HELP code_mcp_auth_singleflight_coalesced_total Concurrent auth lookups coalesced via Singleflight",
      "# TYPE code_mcp_auth_singleflight_coalesced_total counter",
      `code_mcp_auth_singleflight_coalesced_total ${gauges.authSingleflightCoalesced ?? 0}`,
      "# HELP code_mcp_lru_cache_entries Current entries in immutable content LRU cache",
      "# TYPE code_mcp_lru_cache_entries gauge",
      `code_mcp_lru_cache_entries ${gauges.lruCacheEntries ?? 0}`,
      "# HELP code_mcp_lru_cache_hits_total Immutable content LRU cache hits",
      "# TYPE code_mcp_lru_cache_hits_total counter",
      `code_mcp_lru_cache_hits_total ${gauges.lruCacheHits ?? 0}`,
      "# HELP code_mcp_lru_cache_misses_total Immutable content LRU cache misses",
      "# TYPE code_mcp_lru_cache_misses_total counter",
      `code_mcp_lru_cache_misses_total ${gauges.lruCacheMisses ?? 0}`,
      "# HELP code_mcp_auth_total Authentication and rate-limit outcomes",
      "# TYPE code_mcp_auth_total counter",
    ];

    for (const [key, value] of this.authDecisions.entries()) {
      const [provider, result] = key.split("\0");
      lines.push(`code_mcp_auth_total{provider="${escapeLabel(provider)}",result="${escapeLabel(result)}"} ${value}`);
    }

    lines.push(
      "# HELP code_mcp_tool_calls_total MCP tool invocations by status",
      "# TYPE code_mcp_tool_calls_total counter"
    );
    for (const [key, value] of this.toolCalls.entries()) {
      const [tool, status] = key.split("\0");
      lines.push(`code_mcp_tool_calls_total{tool="${escapeLabel(tool)}",status="${escapeLabel(status)}"} ${value}`);
    }

    lines.push(
      "# HELP code_mcp_tool_duration_ms_sum Cumulative MCP tool execution duration in ms",
      "# TYPE code_mcp_tool_duration_ms_sum counter"
    );
    for (const [tool, sum] of this.toolDurationSum.entries()) {
      lines.push(`code_mcp_tool_duration_ms_sum{tool="${escapeLabel(tool)}"} ${sum}`);
    }

    lines.push(
      "# HELP code_mcp_tool_duration_ms_count Count of MCP tool duration observations",
      "# TYPE code_mcp_tool_duration_ms_count counter"
    );
    for (const [tool, count] of this.toolDurationCount.entries()) {
      lines.push(`code_mcp_tool_duration_ms_count{tool="${escapeLabel(tool)}"} ${count}`);
    }

    return `${lines.join("\n")}\n`;
  }
}

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n");
}
