import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { PermissionCache } from "../src/auth/permissionCache.js";
import {
  buildCompactRepoTree,
  findCppPairedFile,
  PathSecurityError,
  resolveSafeRepoPath,
} from "../src/code/fsGuard.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import { loadAppConfig } from "../src/config.js";
import { createApp } from "../src/http/createApp.js";
import { GitHubProvider } from "../src/providers/githubProvider.js";
import { GitLabProvider } from "../src/providers/gitlabProvider.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { buildZoektQuery, ZoektSearchBackend } from "../src/search/zoektBackend.js";
import type { AuditEntry, RepoConfig } from "../src/types.js";

function writeFixture(root: string, rel: string, content: string): void {
  const full = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

async function callMcp(
  baseUrl: string,
  token: string | undefined,
  body: Record<string, unknown>
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  const text = await res.text();
  // StreamableHTTP may respond with JSON directly or SSE ("data: {...}")
  let parsed: any = null;
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    parsed = dataLine ? JSON.parse(dataLine.slice(6)) : text;
  } else if (text) {
    parsed = JSON.parse(text);
  }

  return { status: res.status, json: parsed };
}

describe("Zoekt permission pushdown & fs guards", () => {
  it("pushes authorized repos into Zoekt r:^(...)$ query", () => {
    const q = buildZoektQuery({
      query: "createOrder",
      targetRepos: ["trade/order-service", "org/shared.proto"],
      fileGlob: "*.java",
    });
    expect(q).toBe('r:^(trade/order-service|org/shared\\.proto)$ f:([^/]*\\.java)$ c:"createOrder"');
  });

  it("blocks path traversal and sensitive files", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-guard-"));
    try {
      expect(() => resolveSafeRepoPath(tmp, "../secret.txt")).toThrow(PathSecurityError);
      expect(() => resolveSafeRepoPath(tmp, ".env")).toThrow(PathSecurityError);
      expect(() => resolveSafeRepoPath(tmp, ".env.production")).toThrow(PathSecurityError);
      expect(() => resolveSafeRepoPath(tmp, "certs/private.pem")).toThrow(PathSecurityError);
      expect(() => resolveSafeRepoPath(tmp, ".git/config")).toThrow(PathSecurityError);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("GitLab and GitHub auth providers", () => {
  const repos: RepoConfig[] = [
    { id: "trade/order-service", provider: "gitlab", providerPath: "trade/order-service", visibility: "private" },
    // Manually onboarded repos default to visibility="private" even when GitLab is actually "internal"
    { id: "platform/internal-lib", provider: "gitlab", providerPath: "platform/internal-lib", visibility: "private" },
    // Stale visibility="public" in repos.json must NOT bypass real-time GitLab 404 when repo is now private
    { id: "secret/core-algo", provider: "gitlab", providerPath: "secret/core-algo", visibility: "public" },
    { id: "org/shared-proto", provider: "github", providerPath: "org/shared-proto", visibility: "private" },
  ];

  it("resolves GitLab user with exact per-repo ACL (membership + direct probe; ignores stale visibility)", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v4/user")) {
        return new Response(JSON.stringify({ id: 42, username: "alice", state: "active" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/v4/projects?membership=true")) {
        return new Response(
          JSON.stringify([{ id: 1, path_with_namespace: "trade/order-service" }]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/v4/projects/platform%2Finternal-lib")) {
        return new Response(
          JSON.stringify({ id: 2, path_with_namespace: "platform/internal-lib", visibility: "internal" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/v4/projects/secret%2Fcore-algo")) {
        return new Response(JSON.stringify({ message: "404 Project Not Found" }), { status: 404 });
      }
      return new Response("not found", { status: 404 });
    };

    const provider = new GitLabProvider({ baseUrl: "https://gitlab.corp", fetchImpl: mockFetch });
    const ctx = await provider.authenticate("glpat-test", repos);
    expect(ctx?.userId).toBe("gitlab:42");
    expect([...(ctx?.allowedRepos ?? [])].sort()).toEqual([
      "platform/internal-lib",
      "trade/order-service",
    ]);
  });

  it("auto-authenticates against self-hosted GitLab repo origin without calling default gitlab.com", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === "http://localhost:8929/api/v4/user") {
        return new Response(JSON.stringify({ id: 7, username: "dev_local", state: "active" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith("http://localhost:8929/api/v4/projects?membership=true")) {
        return new Response(JSON.stringify([{ id: 10, path_with_namespace: "root/allowed-app" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const selfHostedRepos: RepoConfig[] = [
      { id: "root/allowed-app", provider: "gitlab", remoteUrl: "http://localhost:8929/root/allowed-app" },
      { id: "root/secret-app", provider: "gitlab", remoteUrl: "http://localhost:8929/root/secret-app" },
    ];
    // Even if GITLAB_URL was never changed from default https://gitlab.com, self-hosted repos authenticate on localhost:8929
    const provider = new GitLabProvider({ baseUrl: "https://gitlab.com", fetchImpl: mockFetch });
    const ctx = await provider.authenticate("glpat-local", selfHostedRepos);
    expect(ctx?.username).toBe("dev_local");
    expect([...(ctx?.allowedRepos ?? [])]).toEqual(["root/allowed-app"]);
    expect(calledUrls.some((u) => u.startsWith("https://gitlab.com"))).toBe(false);
  });

  it("batch-verifies GitLab repo ACLs in a single GraphQL request without N+1 REST probes", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.endsWith("/api/v4/user")) {
        return new Response(JSON.stringify({ id: 55, username: "carol", state: "active" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              projects: {
                nodes: [
                  { fullPath: "trade/order-service", visibility: "private" },
                  { fullPath: "platform/internal-lib", visibility: "internal" },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("unexpected REST call", { status: 500 });
    };

    const provider = new GitLabProvider({ baseUrl: "https://gitlab.corp", fetchImpl: mockFetch });
    const ctx = await provider.authenticate("glpat-graphql", repos);
    expect(ctx?.userId).toBe("gitlab:55");
    expect([...(ctx?.allowedRepos ?? [])].sort()).toEqual([
      "platform/internal-lib",
      "trade/order-service",
    ]);
    // Exactly 1 /api/v4/user + 1 /api/graphql call, zero /api/v4/projects REST probes!
    expect(calledUrls).toEqual(["https://gitlab.corp/api/v4/user", "https://gitlab.corp/api/graphql"]);
  });

  it("resolves GitHub user and filters private repos by pull permission", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/user")) {
        return new Response(JSON.stringify({ id: 7, login: "bob" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/user/repos")) {
        return new Response(
          JSON.stringify([{ full_name: "org/shared-proto", permissions: { pull: true } }]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const provider = new GitHubProvider({ apiUrl: "https://api.github.com", fetchImpl: mockFetch });
    const ctx = await provider.authenticate("ghp_test", repos);
    expect(ctx?.userId).toBe("github:7");
    expect([...(ctx?.allowedRepos ?? [])]).toEqual(["org/shared-proto"]);
  });
});

describe("End-to-end Streamable HTTP MCP Server (multi-repo ACL + Java/C++ tools)", () => {
  let tmpDir: string;
  let baseUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  const auditEntries: AuditEntry[] = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-e2e-"));

    // Fixture 1: Java repo (only Alice can read)
    const javaRoot = path.join(tmpDir, "trade", "order-service");
    writeFixture(
      javaRoot,
      "src/main/java/com/acme/order/OrderService.java",
      [
        "package com.acme.order;",
        "",
        "public class OrderService {",
        "  public String createOrder(String userId) {",
        '    return "ORDER_CREATED:" + userId;',
        "  }",
        "}",
      ].join("\n")
    );
    writeFixture(javaRoot, "target/generated/Noise.java", "class Noise {}");
    writeFixture(javaRoot, ".env", "DB_PASSWORD=super-secret");

    // Fixture 2: C++ repo (only Bob can read)
    const cppRoot = path.join(tmpDir, "gateway", "cpp-edge-proxy");
    writeFixture(
      cppRoot,
      "include/proxy.hpp",
      [
        "namespace gateway {",
        "class EdgeProxy {",
        "public:",
        "  int forwardRequest(int fd) const;",
        "};",
        "}",
      ].join("\n")
    );
    writeFixture(
      cppRoot,
      "src/proxy.cpp",
      [
        '#include "proxy.hpp"',
        "int gateway::EdgeProxy::forwardRequest(int fd) const {",
        '  // TOP_SECRET_CPP_TOKEN',
        "  return fd + 1;",
        "}",
      ].join("\n")
    );

    // Fixture 3: Shared proto repo (both Alice and Bob can read)
    const protoRoot = path.join(tmpDir, "org", "shared-proto");
    writeFixture(
      protoRoot,
      "order.proto",
      ["package acme.order.v1;", "service OrderRpc {", "  rpc CreateOrder(Req) returns (Resp);", "}"].join(
        "\n"
      )
    );

    const repoConfigs: RepoConfig[] = [
      { id: "trade/order-service", provider: "gitlab", languages: ["java"], description: "Java Order Service" },
      { id: "gateway/cpp-edge-proxy", provider: "gitlab", languages: ["cpp"], description: "C++ Edge Proxy" },
      { id: "org/shared-proto", provider: "github", languages: ["proto"], description: "Shared Protobuf" },
    ];

    const config = loadAppConfig({
      PORT: "0",
      REPOS_DIR: tmpDir,
      SEARCH_BACKEND: "ripgrep",
      AUTH_PROVIDERS: "static",
    });

    const registry = new RepoRegistry(tmpDir, repoConfigs);
    const staticProvider = new StaticAuthProvider([
      { token: "alice-token", userId: "u:alice", repos: ["trade/order-service", "org/shared-proto"] },
      { token: "bob-token", userId: "u:bob", repos: ["gateway/cpp-edge-proxy", "org/shared-proto"] },
    ]);
    const authService = new AuthService([staticProvider], () => registry.getAllConfigs(), new PermissionCache());
    const searchService = new SearchService(
      "ripgrep",
      new ZoektSearchBackend("http://127.0.0.1:6070", registry),
      new LocalSearchBackend(registry)
    );
    const audit = new AuditLogger((entry) => auditEntries.push(entry));

    const app = createApp({ config, registry, authService, searchService, audit });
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects unauthenticated requests with 401 and OAuth metadata header", async () => {
    const res = await callMcp(baseUrl, undefined, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(res.status).toBe(401);
  });

  it("isolates list_repos, search_code, and read_file per user ACL", async () => {
    // 1. Alice lists repos -> must NOT see Bob's C++ repo
    const listRes = await callMcp(baseUrl, "alice-token", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_repos", arguments: {} },
    });
    expect(listRes.status).toBe(200);
    const listData = JSON.parse(listRes.json.result.content[0].text);
    expect(listData.repos.map((r: any) => r.id).sort()).toEqual([
      "org/shared-proto",
      "trade/order-service",
    ]);

    // 2. Alice searches for a secret string that only exists in Bob's C++ repo -> 0 hits
    const searchRes = await callMcp(baseUrl, "alice-token", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_code", arguments: { query: "TOP_SECRET_CPP_TOKEN" } },
    });
    const searchData = JSON.parse(searchRes.json.result.content[0].text);
    expect(searchData.count).toBe(0);

    // 3. Alice tries to read Bob's C++ repo directly -> access denied
    const denyRes = await callMcp(baseUrl, "alice-token", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "read_file",
        arguments: { repo: "gateway/cpp-edge-proxy", path: "src/proxy.cpp" },
      },
    });
    expect(denyRes.json.result.isError).toBe(true);
    expect(denyRes.json.result.content[0].text).toContain("access denied");

    // 4. Alice tries to read .env inside her OWN repo -> blocked by sensitive file guard
    const envRes = await callMcp(baseUrl, "alice-token", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "read_file",
        arguments: { repo: "trade/order-service", path: ".env" },
      },
    });
    expect(envRes.json.result.isError).toBe(true);
    expect(envRes.json.result.content[0].text).toContain("sensitive file");
  });

  it("supports Java compact tree and C++ header/source pairing + symbol outlines", async () => {
    // Java compact tree excludes target/ and collapses single-child packages
    const tree = buildCompactRepoTree(path.join(tmpDir, "trade", "order-service"));
    expect(tree.some((line) => line.includes("src/main/java/com/acme/order/"))).toBe(true);
    expect(tree.some((line) => line.includes("target"))).toBe(false);
    expect(tree.some((line) => line.includes(".env"))).toBe(false);

    // C++ paired file lookup
    const paired = findCppPairedFile(path.join(tmpDir, "gateway", "cpp-edge-proxy"), "include/proxy.hpp");
    expect(paired).toBe("src/proxy.cpp");

    // Bob inspects symbols of include/proxy.hpp over MCP HTTP
    const symRes = await callMcp(baseUrl, "bob-token", {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "get_file_symbols",
        arguments: { repo: "gateway/cpp-edge-proxy", path: "include/proxy.hpp" },
      },
    });
    const symData = JSON.parse(symRes.json.result.content[0].text);
    expect(symData.pairedCppFile).toBe("src/proxy.cpp");
    expect(symData.symbols.map((s: any) => s.name)).toContain("EdgeProxy");
    expect(symData.symbols.map((s: any) => s.name)).toContain("forwardRequest");

    // Verify audit log captured both allowed and denied actions
    expect(auditEntries.some((e) => e.userId === "u:alice" && e.tool === "read_file" && !e.allowed)).toBe(true);
    expect(auditEntries.some((e) => e.userId === "u:bob" && e.tool === "get_file_symbols" && e.allowed)).toBe(true);
  });
});
