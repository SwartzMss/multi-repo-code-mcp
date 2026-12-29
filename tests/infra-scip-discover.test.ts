import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { PermissionCache } from "../src/auth/permissionCache.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import {
  decodeScipBinary,
  encodeScipBinary,
  extractScipSymbolTerms,
  SCIP_ROLE_DEFINITION,
  SCIP_ROLE_READ_ACCESS,
} from "../src/code/scipProto.js";
import { ScipIndexStore } from "../src/code/scipStore.js";
import { loadAppConfig } from "../src/config.js";
import { createApp } from "../src/http/createApp.js";
import { MetricsRegistry } from "../src/http/metrics.js";
import { UserRateLimiter } from "../src/http/rateLimit.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { ZoektSearchBackend } from "../src/search/zoektBackend.js";
import {
  discoverGitHubOrgRepos,
  discoverGitLabGroupRepos,
  mergeRepoConfigs,
} from "../src/sync/discover.js";
import type { RepoConfig } from "../src/types.js";

async function callMcp(
  baseUrl: string,
  token: string,
  body: Record<string, unknown>
): Promise<{ status: number; headers: Headers; json: any }> {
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
  return { status: res.status, headers: res.headers, json: parsed };
}

describe("GitLab Group & GitHub Org Auto-Discovery", () => {
  it("discovers GitLab group + GitHub org repos and preserves manual metadata on merge", async () => {
    const gitlabFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/v4/groups/trade/projects")) {
        return new Response(
          JSON.stringify([
            {
              path_with_namespace: "trade/order-service",
              http_url_to_repo: "https://gitlab.corp/trade/order-service.git",
              default_branch: "main",
              visibility: "private",
              description: "From GitLab",
              archived: false,
              topics: ["java", "spring"],
            },
            {
              path_with_namespace: "trade/legacy-archived",
              http_url_to_repo: "https://gitlab.corp/trade/legacy-archived.git",
              archived: true,
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const githubFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/orgs/acme/repos")) {
        return new Response(
          JSON.stringify([
            {
              full_name: "acme/cpp-engine",
              clone_url: "https://github.com/acme/cpp-engine.git",
              default_branch: "main",
              private: true,
              language: "C++",
              description: "Core C++ engine",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const glRepos = await discoverGitLabGroupRepos(
      "https://gitlab.corp",
      "token",
      ["trade"],
      false,
      gitlabFetch
    );
    const ghRepos = await discoverGitHubOrgRepos(
      "https://api.github.com",
      "token",
      ["acme"],
      false,
      githubFetch
    );

    expect(glRepos).toHaveLength(1); // archived skipped
    expect(glRepos[0].languages).toEqual(["java"]);
    expect(ghRepos).toHaveLength(1);
    expect(ghRepos[0].languages).toEqual(["cpp"]);

    // Existing manual annotation (wikiUrl + custom description) must survive merge
    const existing: RepoConfig[] = [
      {
        id: "trade/order-service",
        provider: "gitlab",
        wikiUrl: "https://wiki.corp/order-service",
        description: "Hand-curated order service description",
      },
    ];
    const merged = mergeRepoConfigs(existing, [...glRepos, ...ghRepos], false);
    const order = merged.find((r) => r.id === "trade/order-service");
    expect(order?.wikiUrl).toBe("https://wiki.corp/order-service");
    expect(order?.description).toBe("Hand-curated order service description");
    expect(merged.map((r) => r.id)).toEqual(["acme/cpp-engine", "trade/order-service"]);
  });
});

describe("SCIP binary protobuf parser & term extraction", () => {
  it("encodes and decodes Java & C++ SCIP symbols accurately", () => {
    const javaSym = "scip-java maven com.acme:order 1.0 com/acme/order/OrderService#createOrder().";
    const cppSym = "cxx . . $ gateway/EdgeProxy#forwardRequest(int).";

    expect(extractScipSymbolTerms(javaSym)).toEqual(
      expect.arrayContaining(["createOrder", "OrderService.createOrder", "OrderService#createOrder"])
    );
    expect(extractScipSymbolTerms(cppSym)).toEqual(
      expect.arrayContaining(["forwardRequest", "EdgeProxy::forwardRequest"])
    );

    const binary = encodeScipBinary({
      documents: [
        {
          relativePath: "src/main/java/com/acme/order/OrderService.java",
          language: "java",
          occurrences: [
            { line: 12, col: 16, symbol: javaSym, symbolRoles: SCIP_ROLE_DEFINITION },
            { line: 45, col: 8, symbol: javaSym, symbolRoles: SCIP_ROLE_READ_ACCESS },
          ],
          symbols: [
            {
              symbol: javaSym,
              displayName: "createOrder",
              documentation: ["Creates a new order and publishes OrderCreatedEvent"],
            },
          ],
        },
      ],
    });

    const decoded = decodeScipBinary(binary);
    expect(decoded.documents).toHaveLength(1);
    expect(decoded.documents[0].occurrences).toHaveLength(2);
    expect(decoded.documents[0].occurrences[0].line).toBe(12);
    expect(decoded.documents[0].occurrences[0].symbolRoles).toBe(SCIP_ROLE_DEFINITION);
    expect(decoded.documents[0].symbols[0].displayName).toBe("createOrder");
  });
});

describe("Infrastructure: SCIP upload + hybrid find_symbol + ACL + rate limit + metrics + hot reload", () => {
  let tmpDir: string;
  let reposConfigPath: string;
  let baseUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let scipStore: ScipIndexStore;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-infra-"));
    const reposDir = path.join(tmpDir, "repos");
    const scipDir = path.join(tmpDir, "scip");
    reposConfigPath = path.join(tmpDir, "repos.json");

    // Repo 1 (Java — will have SCIP uploaded)
    const javaFile = path.join(reposDir, "trade", "order-service", "src", "OrderService.java");
    fs.mkdirSync(path.dirname(javaFile), { recursive: true });
    fs.writeFileSync(javaFile, "public class OrderService {\n  public void createOrder() {}\n}\n", "utf8");

    // Repo 2 (C++ — NO SCIP, tests L1 fallback)
    const cppFile = path.join(reposDir, "gateway", "cpp-proxy", "src", "proxy.cpp");
    fs.mkdirSync(path.dirname(cppFile), { recursive: true });
    fs.writeFileSync(cppFile, "int createOrderProxy() { return 0; }\n", "utf8");

    const initialRepos: RepoConfig[] = [
      { id: "trade/order-service", provider: "gitlab", languages: ["java"] },
      { id: "gateway/cpp-proxy", provider: "gitlab", languages: ["cpp"] },
    ];
    fs.writeFileSync(reposConfigPath, JSON.stringify({ repos: initialRepos }, null, 2), "utf8");

    const config = loadAppConfig({
      PORT: "0",
      REPOS_DIR: reposDir,
      SCIP_DIR: scipDir,
      REPOS_CONFIG_PATH: reposConfigPath,
      SEARCH_BACKEND: "ripgrep",
      AUTH_PROVIDERS: "static",
      ADMIN_TOKEN: "secret-admin",
      RATE_LIMIT_RPM: "100",
    });

    const registry = new RepoRegistry(reposDir, initialRepos);
    scipStore = new ScipIndexStore(scipDir);
    const staticProvider = new StaticAuthProvider([
      { token: "alice-tok", userId: "u:alice", repos: ["trade/order-service", "gateway/cpp-proxy"] },
      { token: "bob-tok", userId: "u:bob", repos: ["gateway/cpp-proxy"] },
    ]);
    const authService = new AuthService([staticProvider], () => registry.getAllConfigs(), new PermissionCache());
    const searchService = new SearchService(
      "ripgrep",
      new ZoektSearchBackend("http://127.0.0.1:6070", registry),
      new LocalSearchBackend(registry)
    );
    const audit = new AuditLogger(() => {});
    const metrics = new MetricsRegistry();
    const rateLimiter = new UserRateLimiter(3); // tight limit to test 429 cleanly

    const app = createApp({
      config,
      registry,
      authService,
      searchService,
      audit,
      scipStore,
      metrics,
      rateLimiter,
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
    await new Promise<void>((resolve) => serverHandle.close(() => resolve()));
    scipStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("uploads SCIP via CI endpoint, serves hybrid L2+L1 find_symbol, and enforces ACL", async () => {
    const scipBytes = encodeScipBinary({
      documents: [
        {
          relativePath: "src/OrderService.java",
          language: "java",
          occurrences: [
            {
              line: 2,
              col: 14,
              symbol: "scip-java maven com.acme:order 1.0 com/acme/OrderService#createOrder().",
              symbolRoles: SCIP_ROLE_DEFINITION,
            },
          ],
          symbols: [
            {
              symbol: "scip-java maven com.acme:order 1.0 com/acme/OrderService#createOrder().",
              displayName: "createOrder",
              documentation: ["Compiler-verified SCIP definition"],
            },
          ],
        },
      ],
    });

    // Rejects unauthenticated guest SCIP upload
    const unauthUpload = await fetch(`${baseUrl}/admin/scip/upload?repo=trade/order-service&sha=deadbeef`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from(scipBytes),
    });
    expect(unauthUpload.status).toBe(401);

    // Accepts CI upload with valid ADMIN_TOKEN
    const okUpload = await fetch(`${baseUrl}/admin/scip/upload?repo=trade/order-service&sha=deadbeef`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Admin-Token": "secret-admin",
      },
      body: Buffer.from(scipBytes),
    });
    expect(okUpload.status).toBe(200);
    const uploadJson = (await okUpload.json()) as any;
    expect(uploadJson.symbolCount).toBe(1);

    // Alice (has both repos) calls find_symbol -> gets SCIP hit from trade/order-service
    const aliceRes = await callMcp(baseUrl, "alice-tok", {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "find_symbol", arguments: { symbol: "createOrder", mode: "definition" } },
    });
    expect(aliceRes.status).toBe(200);
    const aliceData = JSON.parse(aliceRes.json.result.content[0].text);
    expect(aliceData.scipRepos).toEqual(["trade/order-service"]);
    expect(aliceData.fallbackRepos).toEqual(["gateway/cpp-proxy"]);
    expect(aliceData.hits.some((h: any) => h.source === "scip" && h.citation === "trade/order-service@main(deadbeef):src/OrderService.java#L2")).toBe(true);

    // Bob (ONLY has gateway/cpp-proxy) calls find_symbol -> MUST NOT receive Alice's SCIP hit
    const bobRes = await callMcp(baseUrl, "bob-tok", {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "find_symbol", arguments: { symbol: "createOrder", mode: "definition" } },
    });
    const bobData = JSON.parse(bobRes.json.result.content[0].text);
    expect(bobData.scipRepos).toEqual([]);
    expect(bobData.hits.every((h: any) => h.repo === "gateway/cpp-proxy")).toBe(true);
  });

  it("enforces per-user rate limit, exposes Prometheus /metrics, and supports hot-reload", async () => {
    // Alice already used 1 request above; limit is 3/min -> 2 more succeed, 4th returns 429
    const r2 = await callMcp(baseUrl, "alice-tok", { jsonrpc: "2.0", id: 20, method: "tools/list" });
    const r3 = await callMcp(baseUrl, "alice-tok", { jsonrpc: "2.0", id: 21, method: "tools/list" });
    const r4 = await callMcp(baseUrl, "alice-tok", { jsonrpc: "2.0", id: 22, method: "tools/list" });
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(r4.status).toBe(429);
    expect(r4.headers.get("retry-after")).toBeTruthy();

    // Bob is unaffected by Alice's rate limit
    const bobOk = await callMcp(baseUrl, "bob-tok", { jsonrpc: "2.0", id: 23, method: "tools/list" });
    expect(bobOk.status).toBe(200);

    // Prometheus metrics endpoint renders expected counters & gauges
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    expect(metricsRes.status).toBe(200);
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain("code_mcp_repos_configured 2");
    expect(metricsText).toContain("code_mcp_scip_indexed_repos 1");
    expect(metricsText).toContain('code_mcp_tool_calls_total{tool="find_symbol",status="ok"}');
    expect(metricsText).toContain('result="rate_limited"');

    // Hot-reload repos.json picks up a 3rd repo without restarting
    const updatedRepos: RepoConfig[] = [
      { id: "trade/order-service", provider: "gitlab" },
      { id: "gateway/cpp-proxy", provider: "gitlab" },
      { id: "platform/new-service", provider: "github" },
    ];
    fs.writeFileSync(reposConfigPath, JSON.stringify({ repos: updatedRepos }, null, 2), "utf8");

    const reloadRes = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { "X-Admin-Token": "secret-admin" },
    });
    expect(reloadRes.status).toBe(200);
    const reloadJson = (await reloadRes.json()) as any;
    expect(reloadJson.configuredRepos).toBe(3);
  });
});
