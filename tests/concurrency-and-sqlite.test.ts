import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { PermissionCache } from "../src/auth/permissionCache.js";
import { LruCache } from "../src/cache/lruCache.js";
import { CallGraphStore } from "../src/code/callGraph.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import {
  encodeScipBinary,
  SCIP_ROLE_DEFINITION,
  SCIP_ROLE_READ_ACCESS,
} from "../src/code/scipProto.js";
import { ScipIndexStore } from "../src/code/scipStore.js";
import { loadAppConfig } from "../src/config.js";
import { createApp } from "../src/http/createApp.js";
import { MetricsRegistry } from "../src/http/metrics.js";
import type { GitAuthProvider } from "../src/providers/gitProvider.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { ZoektSearchBackend } from "../src/search/zoektBackend.js";
import { RefreshManager } from "../src/sync/refreshManager.js";
import type { AuthContext, RepoConfig } from "../src/types.js";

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

describe("Phase 1: High-concurrency foundation (Singleflight + LRU cache + Worker thread)", () => {
  it("coalesces 20 concurrent auth requests for the same token into 1 upstream call via Singleflight", async () => {
    let upstreamCalls = 0;
    const slowProvider: GitAuthProvider = {
      name: "gitlab",
      async authenticate(_token: string, repos: RepoConfig[]): Promise<AuthContext | null> {
        upstreamCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          userId: "gitlab:42",
          username: "alice",
          provider: "gitlab",
          allowedRepos: new Set(repos.map((r) => r.id)),
        };
      },
    };

    const repos: RepoConfig[] = [{ id: "trade/order-service", provider: "gitlab" }];
    const authService = new AuthService(
      [slowProvider],
      () => repos,
      new PermissionCache(60_000)
    );

    const results = await Promise.all(
      Array.from({ length: 20 }, () => authService.authenticate("burst-token", "gitlab"))
    );

    expect(upstreamCalls).toBe(1);
    expect(authService.getCoalescedCount()).toBe(19);
    expect(results.every((r) => r?.userId === "gitlab:42")).toBe(true);
  });

  it("evicts oldest entries under maxEntries / maxBytes budget in LruCache", () => {
    const cache = new LruCache<string>({ maxEntries: 16, maxBytes: 64 * 1024 });
    for (let i = 0; i < 20; i++) {
      cache.set(`k:${i}`, `value-${i}`);
    }
    expect(cache.get("k:0")).toBeUndefined();
    expect(cache.get("k:19")).toBe("value-19");
    const stats = cache.getStats();
    expect(stats.entries).toBe(16);
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
  });
});

describe("Phase 1 & 2 E2E: SQLite WAL multi-branch SCIP, cross-repo linkage, LRU cache & Worker refresh", () => {
  let tmpDir: string;
  let reposDir: string;
  let scipDir: string;
  let graphsDir: string;
  let baseUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let scipStore: ScipIndexStore;
  let callGraphStore: CallGraphStore;
  let contentCache: LruCache<unknown>;
  let refreshManager: RefreshManager;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-phase12-"));
    reposDir = path.join(tmpDir, "repos");
    scipDir = path.join(tmpDir, "scip");
    graphsDir = path.join(tmpDir, "graphs");
    const reposConfigPath = path.join(tmpDir, "repos.json");

    // Repo A: trade/order-service (Git repo with main & release/2.0)
    const repoA = path.join(reposDir, "trade", "order-service");
    fs.mkdirSync(repoA, { recursive: true });
    git(repoA, ["init", "-b", "main"]);
    git(repoA, ["config", "user.name", "Test Bot"]);
    git(repoA, ["config", "user.email", "bot@example.com"]);
    writeFile(
      repoA,
      "src/main/java/com/acme/order/OrderApi.java",
      [
        "package com.acme.order;",
        "public class OrderApi {",
        "  public String submitOrder(String id) {",
        "    return validate(id);",
        "  }",
        "  private String validate(String id) { return id; }",
        "}",
      ].join("\n")
    );
    git(repoA, ["add", "."]);
    git(repoA, ["commit", "-m", "main: add OrderApi"]);

    git(repoA, ["checkout", "-b", "release/2.0"]);
    writeFile(
      repoA,
      "src/main/java/com/acme/order/OrderApi.java",
      [
        "package com.acme.order;",
        "public class OrderApi {",
        "  // release 2.0",
        "  public String submitOrder(String id) {",
        "    return validateV2(id);",
        "  }",
        "  private String validateV2(String id) { return id; }",
        "}",
      ].join("\n")
    );
    git(repoA, ["add", "."]);
    git(repoA, ["commit", "-m", "release/2.0: update OrderApi"]);
    git(repoA, ["checkout", "main"]);

    // Repo B: risk/anti-fraud-engine (references OrderApi#submitOrder from Repo A)
    const repoB = path.join(reposDir, "risk", "anti-fraud-engine");
    fs.mkdirSync(repoB, { recursive: true });
    writeFile(
      repoB,
      "src/main/java/com/acme/risk/FraudWatcher.java",
      "package com.acme.risk;\npublic class FraudWatcher { public void audit() {} }\n"
    );

    const initialRepos: RepoConfig[] = [
      {
        id: "trade/order-service",
        provider: "local",
        defaultBranch: "main",
        trackedBranches: ["main", "release/*"],
        languages: ["java"],
      },
      {
        id: "risk/anti-fraud-engine",
        provider: "local",
        defaultBranch: "main",
        trackedBranches: ["main"],
        languages: ["java"],
      },
    ];
    fs.writeFileSync(reposConfigPath, JSON.stringify({ repos: initialRepos }, null, 2), "utf8");

    const config = loadAppConfig({
      PORT: "0",
      REPOS_DIR: reposDir,
      SCIP_DIR: scipDir,
      GRAPHS_DIR: graphsDir,
      REPOS_CONFIG_PATH: reposConfigPath,
      SEARCH_BACKEND: "ripgrep",
      AUTH_PROVIDERS: "static",
      ADMIN_TOKEN: "phase2-admin",
    });

    const registry = new RepoRegistry(reposDir, initialRepos);
    scipStore = new ScipIndexStore(scipDir);
    callGraphStore = new CallGraphStore(graphsDir);
    contentCache = new LruCache<unknown>({ maxEntries: 200, maxBytes: 8 * 1024 * 1024 });

    // Point workerScriptPath to compiled dist/sync/refreshWorker.js when built
    const compiledWorker = path.resolve(process.cwd(), "dist", "sync", "refreshWorker.js");
    refreshManager = new RefreshManager(registry, callGraphStore, config, {
      contentCache,
      workerScriptPath: fs.existsSync(compiledWorker) ? compiledWorker : undefined,
    });

    const staticProvider = new StaticAuthProvider([
      {
        token: "full-access-tok",
        userId: "u:architect",
        repos: ["trade/order-service", "risk/anti-fraud-engine"],
      },
      {
        token: "trade-only-tok",
        userId: "u:trade-dev",
        repos: ["trade/order-service"],
      },
    ]);
    const authService = new AuthService(
      [staticProvider],
      () => registry.getAllConfigs(),
      new PermissionCache()
    );
    const searchService = new SearchService(
      "ripgrep",
      new ZoektSearchBackend("http://127.0.0.1:6070", registry),
      new LocalSearchBackend(registry)
    );
    const app = createApp({
      config,
      registry,
      authService,
      searchService,
      audit: new AuditLogger(() => {}),
      scipStore,
      callGraphStore,
      refreshManager,
      metrics: new MetricsRegistry(),
      contentCache,
    });

    await new Promise<void>((resolve) => {
      serverHandle = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(serverHandle.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    refreshManager.stop();
    await new Promise<void>((resolve) => serverHandle.close(() => resolve()));
    scipStore.close();
    callGraphStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("supports multi-branch SQLite SCIP upload, cross-repo exact symbol linkage, and strict ACL isolation", async () => {
    const sharedSymbol =
      "scip-java maven com.acme:order-api 1.0 com/acme/order/OrderApi#submitOrder().";

    // 1. Upload SCIP for trade/order-service@main (defines submitOrder at line 3)
    const repoAMainScip = encodeScipBinary({
      documents: [
        {
          relativePath: "src/main/java/com/acme/order/OrderApi.java",
          language: "java",
          occurrences: [
            { line: 3, col: 16, symbol: sharedSymbol, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [
            {
              symbol: sharedSymbol,
              displayName: "submitOrder",
              documentation: ["Submits a trade order (main)"],
            },
          ],
        },
      ],
    });
    const up1 = await fetch(
      `${baseUrl}/admin/scip/upload?repo=trade/order-service&branch=main&sha=1111aaaa`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(repoAMainScip),
      }
    );
    expect(up1.status).toBe(200);

    // 2. Upload SCIP for trade/order-service@release/2.0 (defines submitOrder at line 4)
    const repoARelScip = encodeScipBinary({
      documents: [
        {
          relativePath: "src/main/java/com/acme/order/OrderApi.java",
          language: "java",
          occurrences: [
            { line: 4, col: 16, symbol: sharedSymbol, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [
            {
              symbol: sharedSymbol,
              displayName: "submitOrder",
              documentation: ["Submits a trade order (release/2.0)"],
            },
          ],
        },
      ],
    });
    const up2 = await fetch(
      `${baseUrl}/admin/scip/upload?repo=trade/order-service&branch=${encodeURIComponent("release/2.0")}&sha=2222bbbb`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(repoARelScip),
      }
    );
    expect(up2.status).toBe(200);
    expect(((await up2.json()) as any).branch).toBe("release/2.0");

    // 3. Upload SCIP for risk/anti-fraud-engine@main (references the EXACT same Maven symbol!)
    const repoBScip = encodeScipBinary({
      documents: [
        {
          relativePath: "src/main/java/com/acme/risk/FraudWatcher.java",
          language: "java",
          occurrences: [
            { line: 2, col: 40, symbol: sharedSymbol, symbolRoles: SCIP_ROLE_READ_ACCESS },
          ],
          symbols: [],
        },
      ],
    });
    const up3 = await fetch(
      `${baseUrl}/admin/scip/upload?repo=risk/anti-fraud-engine&branch=main&sha=3333cccc`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(repoBScip),
      }
    );
    expect(up3.status).toBe(200);

    // Verify SQLite WAL persisted distinct repos count = 2 (even though 3 repo-branch rows exist)
    expect(scipStore.countIndexedDistinctRepos()).toBe(2);
    expect(scipStore.listIndexedRepos()).toHaveLength(3);

    // 4. Full-access architect queries find_symbol on default branch -> sees cross-repo linkage!
    const archRes = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "find_symbol", arguments: { symbol: "submitOrder", mode: "all" } },
    });
    const archData = JSON.parse(archRes.json.result.content[0].text);
    expect(archData.scipRepos.sort()).toEqual(["risk/anti-fraud-engine", "trade/order-service"]);
    expect(archData.hits).toHaveLength(2);
    expect(
      archData.hits.some(
        (h: any) => h.repo === "trade/order-service" && h.branch === "main" && h.line === 3 && h.role === "definition"
      )
    ).toBe(true);
    expect(
      archData.hits.some(
        (h: any) => h.repo === "risk/anti-fraud-engine" && h.branch === "main" && h.line === 2 && h.role === "reference"
      )
    ).toBe(true);
    expect(archData.crossRepoSymbols).toEqual([
      {
        symbolId: sharedSymbol,
        definedIn: ["trade/order-service"],
        referencedIn: ["risk/anti-fraud-engine"],
      },
    ]);

    // 5. Querying branch: "release/2.0" returns release/2.0's line 4 SCIP hit!
    const relRes = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "find_symbol",
        arguments: { symbol: "submitOrder", branch: "release/2.0", mode: "definition" },
      },
    });
    const relData = JSON.parse(relRes.json.result.content[0].text);
    expect(relData.scipRepos).toEqual(["trade/order-service"]);
    expect(
      relData.hits.some(
        (h: any) => h.repo === "trade/order-service" && h.branch === "release/2.0" && h.line === 4
      )
    ).toBe(true);

    // 6. Trade-only user MUST NOT leak risk/anti-fraud-engine in hits OR crossRepoSymbols!
    const tradeRes = await callMcp(baseUrl, "trade-only-tok", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "find_symbol", arguments: { symbol: "submitOrder", mode: "all" } },
    });
    const tradeData = JSON.parse(tradeRes.json.result.content[0].text);
    expect(tradeData.hits.every((h: any) => h.repo === "trade/order-service")).toBe(true);
    expect(tradeData.crossRepoSymbols).toEqual([]);
  });

  it("serves repeated immutable Git commit reads from LRU cache and exposes cache metrics", async () => {
    const beforeStats = contentCache.getStats();

    // First call: cache miss -> populates LRU cache
    const r1 = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "read_file",
        arguments: {
          repo: "trade/order-service",
          branch: "release/2.0",
          path: "src/main/java/com/acme/order/OrderApi.java",
          startLine: 1,
          endLine: 4,
        },
      },
    });
    expect(r1.status).toBe(200);
    expect(JSON.parse(r1.json.result.content[0].text).content).toContain("release 2.0");

    // Second call (different line range on same immutable commit SHA): cache hit!
    const r2 = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "read_file",
        arguments: {
          repo: "trade/order-service",
          branch: "release/2.0",
          path: "src/main/java/com/acme/order/OrderApi.java",
          startLine: 5,
          endLine: 7,
        },
      },
    });
    expect(r2.status).toBe(200);
    expect(JSON.parse(r2.json.result.content[0].text).content).toContain("validateV2");

    // Tree & symbols repeated calls also hit LRU cache
    await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "get_repo_tree", arguments: { repo: "trade/order-service", branch: "release/2.0" } },
    });
    await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "get_repo_tree", arguments: { repo: "trade/order-service", branch: "release/2.0" } },
    });

    const afterStats = contentCache.getStats();
    expect(afterStats.hits).toBeGreaterThanOrEqual(beforeStats.hits + 2);
    expect(afterStats.entries).toBeGreaterThanOrEqual(2);

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain("code_mcp_auth_singleflight_coalesced_total");
    expect(metricsText).toContain("code_mcp_lru_cache_hits_total");
    expect(metricsText).toContain("code_mcp_lru_cache_entries");
  });

  it("refreshes multi-branch call graph in background Worker thread (when built) and queries immediately from SQLite WAL", async () => {
    const refreshRes = await fetch(`${baseUrl}/admin/api/refresh?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "phase2-admin" },
      body: JSON.stringify({ repoId: "trade/order-service", force: true }),
    });
    expect(refreshRes.status).toBe(200);
    const json = (await refreshRes.json()) as any;
    expect(json.job.state).toBe("completed");
    expect(json.job.totalBranches).toBe(2);

    // If dist/sync/refreshWorker.js was built, confirm the Worker thread path was used
    const compiledWorker = path.resolve(process.cwd(), "dist", "sync", "refreshWorker.js");
    if (fs.existsSync(compiledWorker)) {
      expect(json.job.logs.some((l: string) => l.includes("Worker 线程"))).toBe(true);
    }

    // Immediately verify SQLite WAL visibility on main thread for both branches
    const mainCg = callGraphStore.queryCallGraph("trade/order-service", "main", "submitOrder");
    const relCg = callGraphStore.queryCallGraph("trade/order-service", "release/2.0", "submitOrder");
    expect(mainCg?.callees.map((c) => c.calleeName)).toContain("validate");
    expect(relCg?.callees.map((c) => c.calleeName)).toContain("validateV2");
  });

  it("compares multi-platform C++ compilation variants (qnx / android / tbox) on a shared codebase via platformMatrix", async () => {
    const canInitSym = "cxx . . $ vehicle/CanBus#initCanBus().";
    const androidAudioSym = "cxx . . $ vehicle/AudioHal#openAndroidAudio().";

    // Upload QNX variant: compiles initCanBus in src/can_qnx.cpp#L42 (does NOT compile openAndroidAudio)
    const qnxScip = encodeScipBinary({
      documents: [
        {
          relativePath: "src/can_qnx.cpp",
          language: "cpp",
          occurrences: [
            { line: 42, col: 6, symbol: canInitSym, symbolRoles: SCIP_ROLE_DEFINITION },
            { line: 88, col: 4, symbol: canInitSym, symbolRoles: SCIP_ROLE_READ_ACCESS },
          ],
          symbols: [{ symbol: canInitSym, displayName: "initCanBus", documentation: ["QNX Neutrino CAN driver"] }],
        },
      ],
    });
    const rQnx = await fetch(
      `${baseUrl}/admin/scip/upload?repo=risk/anti-fraud-engine&branch=main&variant=qnx&sha=aaaa1111`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(qnxScip),
      }
    );
    expect(rQnx.status).toBe(200);
    expect(((await rQnx.json()) as any).variant).toBe("qnx");

    // Upload T-Box variant: compiles initCanBus in src/can_tbox.cpp#L19
    const tboxScip = encodeScipBinary({
      documents: [
        {
          relativePath: "src/can_tbox.cpp",
          language: "cpp",
          occurrences: [
            { line: 19, col: 6, symbol: canInitSym, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [{ symbol: canInitSym, displayName: "initCanBus", documentation: ["T-Box SocketCAN driver"] }],
        },
      ],
    });
    const rTbox = await fetch(
      `${baseUrl}/admin/scip/upload?repo=risk/anti-fraud-engine&branch=main&variant=tbox&sha=aaaa1111`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(tboxScip),
      }
    );
    expect(rTbox.status).toBe(200);

    // Upload Android variant: does NOT compile initCanBus, compiles openAndroidAudio instead
    const androidScip = encodeScipBinary({
      documents: [
        {
          relativePath: "src/audio_android.cpp",
          language: "cpp",
          occurrences: [
            { line: 10, col: 6, symbol: androidAudioSym, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [{ symbol: androidAudioSym, displayName: "openAndroidAudio", documentation: [] }],
        },
      ],
    });
    const rAndroid = await fetch(
      `${baseUrl}/admin/scip/upload?repo=risk/anti-fraud-engine&branch=main&variant=android&sha=aaaa1111`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(androidScip),
      }
    );
    expect(rAndroid.status).toBe(200);

    // Query find_symbol WITHOUT variant -> returns cross-platform platformMatrix (compiledIn vs notCompiledIn)
    const diffRes = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "find_symbol",
        arguments: { symbol: "initCanBus", repos: ["risk/anti-fraud-engine"], mode: "all" },
      },
    });
    const diffData = JSON.parse(diffRes.json.result.content[0].text);
    expect(diffData.platformMatrix).toHaveLength(1);
    const matrix = diffData.platformMatrix[0];
    expect(matrix.indexedVariants).toEqual(["android", "default", "qnx", "tbox"]);
    expect(matrix.compiledIn.map((c: any) => c.variant)).toEqual(["qnx", "tbox"]);
    expect(matrix.compiledIn.find((c: any) => c.variant === "qnx").definitions).toEqual(["src/can_qnx.cpp#L42"]);
    expect(matrix.compiledIn.find((c: any) => c.variant === "tbox").definitions).toEqual(["src/can_tbox.cpp#L19"]);
    expect(matrix.notCompiledIn).toContain("android");

    // Query with explicit variant="qnx" -> filters strictly to QNX hits with [qnx] citation
    const qnxOnlyRes = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "find_symbol",
        arguments: { symbol: "initCanBus", repos: ["risk/anti-fraud-engine"], variant: "qnx", mode: "definition" },
      },
    });
    const qnxOnlyData = JSON.parse(qnxOnlyRes.json.result.content[0].text);
    expect(qnxOnlyData.hits).toHaveLength(1);
    expect(qnxOnlyData.hits[0].variant).toBe("qnx");
    expect(qnxOnlyData.hits[0].citation).toBe("risk/anti-fraud-engine@main[qnx](aaaa1111):src/can_qnx.cpp#L42");
  });

  it("builds compiler-exact SCIP L2 call graphs & file dependency graphs per platform variant and powers get_call_graph", async () => {
    const processSym = "cxx . . $ can/CanEngine#processFrame(1a2b).";
    const parseSym = "cxx . . $ can/CanParser#decode(3c4d).";
    const qnxHalSym = "cxx . . $ hal/QnxCanHal#sendRaw(5e6f).";
    const androidHalSym = "cxx . . $ hal/AndroidBinderHal#dispatch(7a8b).";

    // Upload QNX variant on branch `develop_p35` (uses explicit enclosing_range AND header+cpp split!)
    const qnxGraphScip = encodeScipBinary({
      documents: [
        {
          relativePath: "include/can_engine.h",
          language: "cpp",
          occurrences: [
            { line: 12, col: 8, symbol: processSym, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [
            {
              symbol: processSym,
              displayName: "processFrame",
              documentation: ["int CanEngine::processFrame(const CanFrame& frame)"],
            },
          ],
        },
        {
          relativePath: "src/can_engine.cpp",
          language: "cpp",
          occurrences: [
            { line: 20, col: 15, endLine: 45, symbol: processSym, symbolRoles: SCIP_ROLE_DEFINITION },
            { line: 26, col: 10, symbol: parseSym, symbolRoles: SCIP_ROLE_READ_ACCESS },
            { line: 34, col: 10, symbol: qnxHalSym, symbolRoles: SCIP_ROLE_READ_ACCESS },
          ],
          symbols: [],
        },
        {
          relativePath: "src/can_parser.cpp",
          language: "cpp",
          occurrences: [
            // Intentionally omit endLine to verify fallback line-span inference works on legacy scip.sqlite too
            { line: 10, col: 12, symbol: parseSym, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [{ symbol: parseSym, displayName: "decode", documentation: ["bool CanParser::decode()"] }],
        },
        {
          relativePath: "src/qnx_hal.cpp",
          language: "cpp",
          occurrences: [
            { line: 15, col: 10, endLine: 30, symbol: qnxHalSym, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [{ symbol: qnxHalSym, displayName: "sendRaw", documentation: ["QNX raw CAN transmit"] }],
        },
      ],
    });
    const upQnx = await fetch(
      `${baseUrl}/admin/scip/upload?repo=risk/anti-fraud-engine&branch=develop_p35&variant=qnx&sha=9999qnx`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(qnxGraphScip),
      }
    );
    expect(upQnx.status).toBe(200);

    // Upload Android variant on same branch `develop_p35`: processFrame calls AndroidBinderHal::dispatch instead
    const androidGraphScip = encodeScipBinary({
      documents: [
        {
          relativePath: "src/can_engine.cpp",
          language: "cpp",
          occurrences: [
            { line: 20, col: 15, endLine: 45, symbol: processSym, symbolRoles: SCIP_ROLE_DEFINITION },
            { line: 26, col: 10, symbol: parseSym, symbolRoles: SCIP_ROLE_READ_ACCESS },
            { line: 38, col: 10, symbol: androidHalSym, symbolRoles: SCIP_ROLE_READ_ACCESS },
          ],
          symbols: [{ symbol: processSym, displayName: "processFrame", documentation: [] }],
        },
        {
          relativePath: "src/can_parser.cpp",
          language: "cpp",
          occurrences: [
            { line: 10, col: 12, symbol: parseSym, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [{ symbol: parseSym, displayName: "decode", documentation: [] }],
        },
        {
          relativePath: "src/android_hal.cpp",
          language: "cpp",
          occurrences: [
            { line: 18, col: 10, endLine: 40, symbol: androidHalSym, symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [{ symbol: androidHalSym, displayName: "dispatch", documentation: ["Android Binder CAN dispatch"] }],
        },
      ],
    });
    const upAnd = await fetch(
      `${baseUrl}/admin/scip/upload?repo=risk/anti-fraud-engine&branch=develop_p35&variant=android&sha=9999and`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Admin-Token": "phase2-admin" },
        body: Buffer.from(androidGraphScip),
      }
    );
    expect(upAnd.status).toBe(200);

    // 1. Admin /admin/api/graph auto-prefers SCIP L2 and switches platform variants cleanly
    const qnxGraphRes = await fetch(
      `${baseUrl}/admin/api/graph?repo=risk/anti-fraud-engine&branch=develop_p35&variant=qnx`
    );
    expect(qnxGraphRes.status).toBe(200);
    const qnxGraph = (await qnxGraphRes.json()) as any;
    expect(qnxGraph.indexed).toBe(true);
    expect(qnxGraph.source).toBe("scip");
    expect(qnxGraph.hasScip).toBe(true);
    expect(qnxGraph.variant).toBe("qnx");
    expect(qnxGraph.availableVariants).toEqual(["android", "qnx"]);
    // Canonical definition picks src/can_engine.cpp (impl body), NOT include/can_engine.h
    const procNode = qnxGraph.nodes.find((n: any) => n.label === "processFrame");
    expect(procNode?.path).toBe("src/can_engine.cpp");
    expect(qnxGraph.nodes.some((n: any) => n.label === "sendRaw")).toBe(true);
    expect(qnxGraph.nodes.some((n: any) => n.label === "dispatch")).toBe(false);
    expect(qnxGraph.edges.some((e: any) => e.source === processSym && e.target === qnxHalSym)).toBe(true);
    expect(qnxGraph.edges.some((e: any) => e.source === processSym && e.target === parseSym)).toBe(true);

    // 2. File dependency graph mode uses compiler-verified cross-file symbol references
    const fileGraphRes = await fetch(
      `${baseUrl}/admin/api/graph?repo=risk/anti-fraud-engine&branch=develop_p35&variant=qnx&mode=file`
    );
    expect(fileGraphRes.status).toBe(200);
    const fileGraph = (await fileGraphRes.json()) as any;
    expect(fileGraph.source).toBe("scip");
    expect(
      fileGraph.edges.some(
        (e: any) => e.source === "file:src/can_engine.cpp" && e.target === "file:src/qnx_hal.cpp"
      )
    ).toBe(true);

    // 3. MCP tool `get_call_graph` automatically returns SCIP L2 per platform variant
    const mcpQnxRes = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: {
        name: "get_call_graph",
        arguments: {
          repo: "risk/anti-fraud-engine",
          symbol: "processFrame",
          branch: "develop_p35",
          variant: "qnx",
        },
      },
    });
    const mcpQnx = JSON.parse(mcpQnxRes.json.result.content[0].text);
    expect(mcpQnx.source).toBe("scip");
    expect(mcpQnx.variant).toBe("qnx");
    expect(mcpQnx.callees.map((c: any) => c.calleeName)).toContain("QnxCanHal::sendRaw");
    expect(mcpQnx.callees.map((c: any) => c.calleeName)).not.toContain("AndroidBinderHal::dispatch");

    const mcpAndRes = await callMcp(baseUrl, "full-access-tok", {
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: {
        name: "get_call_graph",
        arguments: {
          repo: "risk/anti-fraud-engine",
          symbol: "processFrame",
          branch: "develop_p35",
          variant: "android",
        },
      },
    });
    const mcpAnd = JSON.parse(mcpAndRes.json.result.content[0].text);
    expect(mcpAnd.source).toBe("scip");
    expect(mcpAnd.variant).toBe("android");
    expect(mcpAnd.callees.map((c: any) => c.calleeName)).toContain("AndroidBinderHal::dispatch");
    expect(mcpAnd.callees.map((c: any) => c.calleeName)).not.toContain("QnxCanHal::sendRaw");
  });
});
