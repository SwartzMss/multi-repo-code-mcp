/**
 * Lightweight in-memory MCP tool invocation & auth metrics registry
 * backing the Web Console overview statistics.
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
}
