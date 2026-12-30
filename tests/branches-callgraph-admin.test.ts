import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { PermissionCache } from "../src/auth/permissionCache.js";
import { CallGraphStore } from "../src/code/callGraph.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import { loadAppConfig } from "../src/config.js";
import { createApp } from "../src/http/createApp.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { buildZoektQuery, ZoektSearchBackend } from "../src/search/zoektBackend.js";
import { RefreshManager } from "../src/sync/refreshManager.js";
import type { RepoConfig } from "../src/types.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

async function callMcp(baseUrl: string, token: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
    parsed = dataLine ? JSON.parse(dataLine.slice(6)) : text;
  } else if (text) {
    parsed = JSON.parse(text);
  }
  return { status: res.status, json: parsed };
}

describe("Multi-branch support, call-graph refresh pipeline, and Admin Web Console", () => {
  let tmpDir: string;
  let reposDir: string;
  let graphsDir: string;
  let reposConfigPath: string;
  let baseUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let refreshManager: RefreshManager;
  let callGraphStore: CallGraphStore;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-branch-"));
    reposDir = path.join(tmpDir, "repos");
    graphsDir = path.join(tmpDir, "graphs");
    reposConfigPath = path.join(tmpDir, "repos.json");

    // Create a real multi-branch Java git repo ("main" and "release/2.0")
    const javaRepoDir = path.join(reposDir, "trade", "order-service");
    fs.mkdirSync(javaRepoDir, { recursive: true });
    git(javaRepoDir, ["init", "-b", "main"]);
    git(javaRepoDir, ["config", "user.name", "Test Bot"]);
    git(javaRepoDir, ["config", "user.email", "bot@example.com"]);

    writeFile(
      javaRepoDir,
      "src/main/java/com/acme/order/OrderService.java",
      [
        "package com.acme.order;",
        "import com.acme.pay.PaymentClient;",
        "public class OrderService {",
        "  public void createOrder() {",
        "    validateStock();",
        "    chargePayment();",
        "  }",
        "  private void validateStock() {}",
        "  private void chargePayment() {}",
        "}",
      ].join("\n")
    );
    git(javaRepoDir, ["add", "."]);
    git(javaRepoDir, ["commit", "-m", "main: initial order flow"]);

    // Create release/2.0 branch with an extra refund/risk step & extra file
    git(javaRepoDir, ["checkout", "-b", "release/2.0"]);
    writeFile(
      javaRepoDir,
      "src/main/java/com/acme/order/OrderService.java",
      [
        "package com.acme.order;",
        "import com.acme.risk.RiskEngine;",
        "public class OrderService {",
        "  public void createOrder() {",
        "    checkRiskV2();",
        "    chargePayment();",
        "  }",
        "  private void checkRiskV2() {}",
        "  private void chargePayment() {}",
        "}",
      ].join("\n")
    );
    writeFile(
      javaRepoDir,
      "src/main/java/com/acme/order/ReleaseOnlyController.java",
      "package com.acme.order;\npublic class ReleaseOnlyController { public void submit() { createOrder(); } }\n"
    );
    git(javaRepoDir, ["add", "."]);
    git(javaRepoDir, ["commit", "-m", "release/2.0: add risk v2 check"]);
    // Switch working tree back to main so release/2.0 is ONLY read from git object store
    git(javaRepoDir, ["checkout", "main"]);

    const initialRepos: RepoConfig[] = [
      {
        id: "trade/order-service",
        provider: "local",
        defaultBranch: "main",
        trackedBranches: ["main", "release/*"],
        languages: ["java"],
        description: "Java Order Service",
      },
    ];
    fs.writeFileSync(reposConfigPath, JSON.stringify({ repos: initialRepos }, null, 2), "utf8");

    const config = loadAppConfig({
      PORT: "0",
      REPOS_DIR: reposDir,
      GRAPHS_DIR: graphsDir,
      REPOS_CONFIG_PATH: reposConfigPath,
      SEARCH_BACKEND: "ripgrep",
      AUTH_PROVIDERS: "static",
      ADMIN_TOKEN: "admin-123",
    });

    const registry = new RepoRegistry(reposDir, initialRepos);
    callGraphStore = new CallGraphStore(graphsDir);
    refreshManager = new RefreshManager(registry, callGraphStore, config);
    const staticProvider = new StaticAuthProvider([
      { token: "alice-tok", userId: "u:alice", repos: ["*"] },
      { token: "restricted-tok", userId: "u:restricted", repos: [] },
    ]);
    const authService = new AuthService([staticProvider], () => registry.getAllConfigs(), new PermissionCache());
    const searchService = new SearchService(
      "ripgrep",
      new ZoektSearchBackend("http://127.0.0.1:6070", registry),
      new LocalSearchBackend(registry)
    );
    const audit = new AuditLogger(() => {});

    const app = createApp({
      config,
      registry,
      authService,
      searchService,
      audit,
      callGraphStore,
      refreshManager,
    });

    await new Promise<void>((resolve) => {
      serverHandle = app.listen(0, "127.0.0.1", () => {
        const addr = serverHandle.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    refreshManager.stop();
    await new Promise<void>((resolve) => serverHandle.close(() => resolve()));
    callGraphStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("pushes branch filter b:^...$ into Zoekt queries alongside repo ACLs", () => {
    const q = buildZoektQuery({
      query: "checkRiskV2",
      targetRepos: ["trade/order-service"],
      branch: "release/2.0",
    });
    expect(q).toBe('r:^(trade/order-service)$ b:^release/2\\.0$ c:"checkRiskV2"');
  });

  it("refreshes multi-branch code knowledge & call graph, tracks progress, and exposes Admin UI", async () => {
    // 1. Trigger synchronous refresh via Admin API
    const refreshRes = await fetch(`${baseUrl}/admin/api/refresh?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({ repoId: "trade/order-service", force: true }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshJson = (await refreshRes.json()) as any;
    expect(refreshJson.job.state).toBe("completed");
    expect(refreshJson.job.percent).toBe(100);
    expect(refreshJson.job.totalBranches).toBe(2);
    expect(refreshJson.job.completedBranches).toBe(2);
    expect(refreshJson.job.noChanges).toBe(false);

    // 1b. Second incremental refresh on unchanged commits marks noChanges=true and keeps only 1 job row per repo
    const secondRefreshRes = await fetch(`${baseUrl}/admin/api/refresh?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({ repoId: "trade/order-service", force: false }),
    });
    expect(secondRefreshRes.status).toBe(200);
    const secondRefreshJson = (await secondRefreshRes.json()) as any;
    expect(secondRefreshJson.job.noChanges).toBe(true);
    expect(secondRefreshJson.job.skippedBranches).toBe(2);

    // 2. Admin overview exposes exact branch counts, branch snapshots, and deduplicated job list
    const overviewRes = await fetch(`${baseUrl}/admin/api/overview`, {
      headers: { "X-Admin-Token": "admin-123" },
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as any;
    expect(overview.jobs).toHaveLength(1);
    expect(overview.jobs[0].noChanges).toBe(true);
    expect(overview.summary.totalRepos).toBe(1);
    expect(overview.summary.totalIndexedBranches).toBe(2);
    expect(overview.repos[0].branchCount).toBe(2);
    expect(overview.repos[0].indexedBranches.map((b: any) => b.branch).sort()).toEqual([
      "main",
      "release/2.0",
    ]);

    // 3. Built-in /admin Web Console HTML renders cleanly with 4 dedicated views
    const uiRes = await fetch(`${baseUrl}/admin`);
    expect(uiRes.status).toBe(200);
    const html = await uiRes.text();
    expect(html).toContain("Code MCP 服务台");
    expect(html).toContain('id="view-overview"');
    expect(html).toContain('id="view-repos"');
    expect(html).toContain('id="view-graph"');
    expect(html).toContain('id="view-connect"');
    expect(html).toContain('id="view-audit"');

    // 3b. Overview analytics & interactive Knowledge Graph API (/admin/api/graph)
    expect(overview.analytics.symbolKinds.length).toBeGreaterThan(0);
    expect(overview.repos[0].totalSymbols).toBeGreaterThan(0);

    const graphRes = await fetch(
      `${baseUrl}/admin/api/graph?repo=trade/order-service&branch=${encodeURIComponent("release/2.0")}&symbol=createOrder`,
      { headers: { "X-Admin-Token": "admin-123" } }
    );
    expect(graphRes.status).toBe(200);
    const graphJson = (await graphRes.json()) as any;
    expect(graphJson.indexed).toBe(true);
    expect(graphJson.nodes.some((n: any) => n.label === "createOrder" && n.isFocus)).toBe(true);
    expect(graphJson.nodes.some((n: any) => n.label === "checkRiskV2")).toBe(true);
    expect(graphJson.nodes.some((n: any) => n.label === "submit")).toBe(true);
    expect(graphJson.edges.length).toBeGreaterThanOrEqual(2);
    expect(graphJson.topHubs.length).toBeGreaterThan(0);

    const fileGraphRes = await fetch(
      `${baseUrl}/admin/api/graph?repo=trade/order-service&branch=${encodeURIComponent("release/2.0")}&mode=file`,
      { headers: { "X-Admin-Token": "admin-123" } }
    );
    expect(fileGraphRes.status).toBe(200);
    const fileGraph = (await fileGraphRes.json()) as any;
    expect(fileGraph.mode).toBe("file");
    expect(fileGraph.nodes.length).toBeGreaterThanOrEqual(2);
    expect(fileGraph.edges.length).toBeGreaterThanOrEqual(1);

    // 3c. Branch auto-detection endpoint (/admin/api/detect-branches)
    const detectRes = await fetch(`${baseUrl}/admin/api/detect-branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({ repoId: "trade/order-service" }),
    });
    expect(detectRes.status).toBe(200);
    const detectJson = (await detectRes.json()) as any;
    expect(detectJson.defaultBranch).toBe("main");
    expect(detectJson.branches).toEqual(expect.arrayContaining(["main", "release/2.0"]));

    // 4. Update scheduler interval live without restart
    const schedRes = await fetch(`${baseUrl}/admin/api/scheduler`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({ intervalMinutes: 15 }),
    });
    expect(schedRes.status).toBe(200);
    const schedJson = (await schedRes.json()) as any;
    expect(schedJson.schedule.intervalMinutes).toBe(15);
  });

  it("supports branch-aware MCP tools: list_branches, read_file, search_code, get_call_graph", async () => {
    // 1. list_branches returns both main and release/2.0
    const brRes = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_branches", arguments: { repo: "trade/order-service" } },
    });
    const brData = JSON.parse(brRes.json.result.content[0].text);
    expect(brData.branchCount).toBe(2);
    expect(brData.branches.map((b: any) => b.name)).toContain("release/2.0");

    // 2. read_file on default branch (main) vs release/2.0 returns distinct branch code & citations
    const mainRead = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "read_file",
        arguments: {
          repo: "trade/order-service",
          path: "src/main/java/com/acme/order/OrderService.java",
        },
      },
    });
    const mainFile = JSON.parse(mainRead.json.result.content[0].text);
    expect(mainFile.branch).toBe("main");
    expect(mainFile.content).toContain("validateStock()");
    expect(mainFile.citation).toContain("trade/order-service@main(");

    const relRead = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "read_file",
        arguments: {
          repo: "trade/order-service",
          branch: "release/2.0",
          path: "src/main/java/com/acme/order/OrderService.java",
        },
      },
    });
    const relFile = JSON.parse(relRead.json.result.content[0].text);
    expect(relFile.branch).toBe("release/2.0");
    expect(relFile.content).toContain("checkRiskV2()");
    expect(relFile.citation).toContain("trade/order-service@release/2.0(");

    // 3. search_code with branch: "release/2.0" finds checkRiskV2 only on release/2.0
    const mainSearch = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "search_code", arguments: { query: "checkRiskV2" } },
    });
    expect(JSON.parse(mainSearch.json.result.content[0].text).count).toBe(0);

    const relSearch = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "search_code", arguments: { query: "checkRiskV2", branch: "release/2.0" } },
    });
    const relSearchData = JSON.parse(relSearch.json.result.content[0].text);
    expect(relSearchData.count).toBeGreaterThan(0);
    expect(relSearchData.hits[0].branch).toBe("release/2.0");

    // 4. get_call_graph distinguishes main callees vs release/2.0 callers & callees
    const mainGraphRes = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "get_call_graph",
        arguments: { repo: "trade/order-service", symbol: "createOrder", branch: "main" },
      },
    });
    const mainGraph = JSON.parse(mainGraphRes.json.result.content[0].text);
    expect(mainGraph.callees.map((c: any) => c.calleeName)).toContain("validateStock");
    expect(mainGraph.callees.map((c: any) => c.calleeName)).not.toContain("checkRiskV2");

    const relGraphRes = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "get_call_graph",
        arguments: { repo: "trade/order-service", symbol: "createOrder", branch: "release/2.0" },
      },
    });
    const relGraph = JSON.parse(relGraphRes.json.result.content[0].text);
    expect(relGraph.callees.map((c: any) => c.calleeName)).toContain("checkRiskV2");
    expect(relGraph.callers.map((c: any) => c.callerName)).toContain("ReleaseOnlyController.submit");

    // 4b. Cross-branch git_log works for a file that ONLY exists on release/2.0 (not checked out on main)
    const relLogRes = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 71,
      method: "tools/call",
      params: {
        name: "git_log",
        arguments: {
          repo: "trade/order-service",
          branch: "release/2.0",
          path: "src/main/java/com/acme/order/ReleaseOnlyController.java",
        },
      },
    });
    expect(relLogRes.json.result.isError).toBeUndefined();
    const relLogData = JSON.parse(relLogRes.json.result.content[0].text);
    expect(relLogData.branch).toBe("release/2.0");
    expect(relLogData.commits.length).toBeGreaterThanOrEqual(1);

    // 4c. Cross-branch git_blame returns line-level SHA & author on release/2.0
    const blameRes = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 72,
      method: "tools/call",
      params: {
        name: "git_blame",
        arguments: {
          repo: "trade/order-service",
          branch: "release/2.0",
          path: "src/main/java/com/acme/order/OrderService.java",
          startLine: 1,
          endLine: 20,
        },
      },
    });
    expect(blameRes.json.result.isError).toBeUndefined();
    const blameData = JSON.parse(blameRes.json.result.content[0].text);
    expect(blameData.branch).toBe("release/2.0");
    expect(blameData.lines.length).toBeGreaterThan(0);
    expect(blameData.lines.some((l: any) => l.code.includes("checkRiskV2"))).toBe(true);
    expect(blameData.lines[0].author).toBeTruthy();

    // 4d. git_diff compares main vs release/2.0 cleanly and lists changed files + unified hunks
    const diffRes = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 73,
      method: "tools/call",
      params: {
        name: "git_diff",
        arguments: {
          repo: "trade/order-service",
          baseRef: "main",
          headRef: "release/2.0",
        },
      },
    });
    expect(diffRes.json.result.isError).toBeUndefined();
    const diffData = JSON.parse(diffRes.json.result.content[0].text);
    expect(diffData.filesChanged.some((f: any) => f.path.includes("OrderService.java"))).toBe(true);
    expect(diffData.filesChanged.some((f: any) => f.path.includes("ReleaseOnlyController.java"))).toBe(true);
    expect(diffData.diff).toContain("checkRiskV2");

    // 5. ACL check: unauthorized user cannot query get_call_graph, git_blame, git_diff, or list_branches
    const denyGraph = await callMcp(baseUrl, "restricted-tok", {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "get_call_graph", arguments: { repo: "trade/order-service", symbol: "createOrder" } },
    });
    expect(denyGraph.json.result.isError).toBe(true);

    const denyDiff = await callMcp(baseUrl, "restricted-tok", {
      jsonrpc: "2.0",
      id: 81,
      method: "tools/call",
      params: { name: "git_diff", arguments: { repo: "trade/order-service", baseRef: "main", headRef: "release/2.0" } },
    });
    expect(denyDiff.json.result.isError).toBe(true);
  });

  it("supports hot manual repo onboarding, editing, and deletion via Admin API", async () => {
    const addRes = await fetch(`${baseUrl}/admin/api/repos`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({
        id: "gateway/cpp-proxy",
        provider: "gitlab",
        remoteUrl: "https://gitlab.example.com/gateway/cpp-proxy.git",
        defaultBranch: "main",
        trackedBranches: ["main", "develop", "release/*"],
        languages: ["cpp"],
        wikiUrl: "https://wiki.example.com/cpp-proxy",
      }),
    });
    expect(addRes.status).toBe(201);

    const editRes = await fetch(`${baseUrl}/admin/api/repos`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({
        id: "gateway/cpp-proxy",
        provider: "gitlab",
        defaultBranch: "main",
        trackedBranches: ["main", "release/3.0"],
        languages: ["cpp", "proto"],
        description: "Updated edge proxy",
      }),
    });
    expect(editRes.status).toBe(200);

    const delRes = await fetch(`${baseUrl}/admin/api/repos?id=gateway/cpp-proxy`, {
      method: "DELETE",
      headers: { "X-Admin-Token": "admin-123" },
    });
    expect(delRes.status).toBe(200);
  });

  it("ignores untracked branches when computing tracked branch coverage", async () => {
    const javaRepoDir = path.join(reposDir, "trade", "order-service");
    git(javaRepoDir, ["branch", "feature/untracked-wip", "main"]);

    // Refresh refreshes cached git branch snapshot while still only scanning tracked branches
    const refRes = await fetch(`${baseUrl}/admin/api/refresh?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({ repoId: "trade/order-service", force: false }),
    });
    expect(refRes.status).toBe(200);

    const overviewRes = await fetch(`${baseUrl}/admin/api/overview`);
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as any;
    expect(overview.repos[0].branchCount).toBe(3);
    expect(overview.repos[0].trackedBranchCount).toBe(2);
    expect(overview.repos[0].trackedIndexedCount).toBe(2);
    expect(overview.summary.totalDiscoveredBranches).toBe(3);
    expect(overview.summary.totalTrackedBranches).toBe(2);
    expect(overview.summary.totalTrackedIndexedBranches).toBe(2);
    expect(overview.repos[0].branches.map((b: any) => b.name).sort()).toEqual([
      "main",
      "release/2.0",
    ]);

    // Unchecking release/2.0 from trackedBranches prunes its orphaned L1 snapshot on next refresh!
    const editTrackedRes = await fetch(`${baseUrl}/admin/api/repos`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({
        id: "trade/order-service",
        provider: "local",
        defaultBranch: "main",
        trackedBranches: ["main"],
      }),
    });
    expect(editTrackedRes.status).toBe(200);

    const pruneRefRes = await fetch(`${baseUrl}/admin/api/refresh?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "admin-123" },
      body: JSON.stringify({ repoId: "trade/order-service", force: false }),
    });
    expect(pruneRefRes.status).toBe(200);

    const overviewAfterPrune = (await (await fetch(`${baseUrl}/admin/api/overview`)).json()) as any;
    expect(overviewAfterPrune.repos[0].indexedBranches.map((b: any) => b.branch)).toEqual(["main"]);
  });
});
