import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { PermissionCache } from "../src/auth/permissionCache.js";
import { sliceTextLines } from "../src/code/fsGuard.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import { encodeScipBinary, SCIP_ROLE_DEFINITION } from "../src/code/scipProto.js";
import { ScipIndexStore } from "../src/code/scipStore.js";
import { assertSafeRepoId, loadAppConfig } from "../src/config.js";
import { renderAdminUiHtml, resolvePortalPublicDir } from "../src/http/adminUi.js";
import { createApp, inferRepoId, inferRepoProvider } from "../src/http/createApp.js";
import { GitLabProvider } from "../src/providers/gitlabProvider.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { buildZoektQuery, ZoektSearchBackend } from "../src/search/zoektBackend.js";
import { mergeRepoConfigs } from "../src/sync/discover.js";
import {
  assertSafeRemoteUrl,
  fetchRemoteRepoVisibility,
  parseLsRemoteOutput,
  syncRepository,
} from "../src/sync/gitSync.js";
import type { RepoConfig } from "../src/types.js";

describe("Code review security & edge-case regressions", () => {
  it("renders syntactically valid client-side JavaScript modules in public/ without native alert/confirm", () => {
    const html = renderAdminUiHtml(true);
    const pubDir = resolvePortalPublicDir();
    const jsDir = path.join(pubDir, "js");
    const jsFiles = fs
      .readdirSync(jsDir)
      .filter((f) => f.endsWith(".js"))
      .sort();
    expect(jsFiles.length).toBeGreaterThanOrEqual(7);

    // Parse every modular JS file with V8 Function constructor and block browser-native popups
    for (const file of jsFiles) {
      const code = fs.readFileSync(path.join(jsDir, file), "utf8");
      expect(() => new Function(code)).not.toThrow();
      expect(code).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
      expect(html).toContain(`/assets/js/${file}`);
    }
    expect(html).toContain('/assets/styles.css');
    expect(fs.existsSync(path.join(pubDir, "styles.css"))).toBe(true);

    // Ensure manual provider, visibility, localPath, and ID fields have been removed from Portal UI
    expect(html).not.toContain('id="fProvider"');
    expect(html).not.toContain('id="filterProvider"');
    expect(html).not.toContain('id="fId"');
    expect(html).not.toContain('id="fVisibility"');
    expect(html).not.toContain('id="fLocalPath"');
    // Ensure all 5 workspace views exist
    expect(html).toContain('id="view-overview"');
    expect(html).toContain('id="view-repos"');
    expect(html).toContain('id="view-graph"');
    expect(html).toContain('id="view-connect"');
    expect(html).toContain('id="view-audit"');
  });

  it("auto-syncs repository visibility from GitLab and GitHub APIs", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "http://localhost:8929/api/v4/projects/root%2Ftest") {
        return new Response(JSON.stringify({ visibility: "internal" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/SwartzMss/multi-repo-code-mcp") {
        return new Response(JSON.stringify({ private: false, visibility: "public" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const cfg = {
      gitlabUrl: "https://gitlab.example.com",
      githubApiUrl: "https://api.github.com",
    };
    const glVis = await fetchRemoteRepoVisibility(
      { id: "root/test", provider: "gitlab", remoteUrl: "http://localhost:8929/root/test" },
      cfg,
      mockFetch
    );
    const ghVis = await fetchRemoteRepoVisibility(
      {
        id: "SwartzMss/multi-repo-code-mcp",
        provider: "github",
        remoteUrl: "https://github.com/SwartzMss/multi-repo-code-mcp",
      },
      cfg,
      mockFetch
    );
    expect(glVis).toBe("internal");
    expect(ghVis).toBe("public");
  });

  it("parses git ls-remote --symref output and blocks unsafe remote URLs", () => {
    const sample = [
      "ref: refs/heads/master\tHEAD",
      "1111111111111111111111111111111111111111\tHEAD",
      "2222222222222222222222222222222222222222\trefs/heads/feature/login",
      "3333333333333333333333333333333333333333\trefs/heads/develop",
      "1111111111111111111111111111111111111111\trefs/heads/master",
      "4444444444444444444444444444444444444444\trefs/heads/release/2.0",
    ].join("\n");
    const parsed = parseLsRemoteOutput(sample);
    expect(parsed.defaultBranch).toBe("master");
    expect(parsed.branches).toEqual(["master", "develop", "release/2.0", "feature/login"]);

    expect(() => assertSafeRemoteUrl("file:///etc/passwd")).toThrow();
    expect(() => assertSafeRemoteUrl("--upload-pack=evil")).toThrow();
    expect(() => assertSafeRemoteUrl("C:\\repos\\secret")).toThrow();
    expect(assertSafeRemoteUrl("http://localhost:8929/root/test")).toBe("http://localhost:8929/root/test");
    expect(assertSafeRemoteUrl("git@gitlab.corp:trade/order.git")).toBe("git@gitlab.corp:trade/order.git");
  });

  it("auto-detects GitLab / GitHub / local provider and readable repo ID from remoteUrl", () => {
    const cfg = {
      gitlabUrl: "https://git.corp.internal",
      githubApiUrl: "https://api.github.com",
      authProviders: ["gitlab", "github"] as Array<"gitlab" | "github" | "static">,
    };
    expect(inferRepoProvider("http://localhost:8929/root/test", cfg)).toBe("gitlab");
    expect(inferRepoProvider("https://github.com/acme/demo.git", cfg)).toBe("github");
    expect(inferRepoProvider("git@github.com:acme/demo.git", cfg)).toBe("github");
    expect(inferRepoProvider("https://gitlab.example.com/trade/order.git", cfg)).toBe("gitlab");
    expect(inferRepoProvider("git@git.corp.internal:trade/order.git", cfg)).toBe("gitlab");
    expect(inferRepoProvider("", cfg)).toBe("local");
    expect(inferRepoProvider(undefined, cfg)).toBe("local");

    expect(inferRepoId("http://localhost:8929/root/test")).toBe("root/test");
    expect(inferRepoId("http://localhost:8929/root/test.git")).toBe("root/test");
    expect(inferRepoId("http://localhost:8929/root/test/-/tree/main")).toBe("root/test");
    expect(inferRepoId("git@github.com:SwartzMss/multi-repo-code-mcp.git")).toBe("SwartzMss/multi-repo-code-mcp");
    expect(inferRepoId("ssh://git@gitlab.corp:2222/team/sub/order.git")).toBe("team/sub/order");
    expect(inferRepoId(undefined, "C:\\repos\\my-service")).toBe("my-service");
  });

  it("prevents Zoekt query operator injection when isRegex is true", () => {
    const q = buildZoektQuery({
      query: "foo OR r:secret/repo",
      targetRepos: ["trade/order-service"],
      isRegex: true,
    });
    // Entire user regex is wrapped inside c:/.../, so `OR r:secret/repo` is treated as literal content pattern
    expect(q).toBe("r:^(trade/order-service)$ c:/foo OR r:secret\\/repo/");
  });

  it("rejects path traversal in repository IDs", () => {
    expect(() => assertSafeRepoId("../../etc")).toThrow();
    expect(() => assertSafeRepoId("trade/../secret")).toThrow();
    expect(() => assertSafeRepoId("trade\\order")).toThrow();
    expect(assertSafeRepoId("/trade/order-service/")).toBe("trade/order-service");
  });

  it("does not grant internal GitLab repos to external GitLab users", async () => {
    const repos: RepoConfig[] = [
      { id: "platform/internal-lib", provider: "gitlab", visibility: "internal" },
      { id: "platform/public-sdk", provider: "gitlab", visibility: "public" },
    ];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v4/user")) {
        return new Response(
          JSON.stringify({ id: 99, username: "contractor", state: "active", external: true }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/v4/projects?membership=true")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/v4/projects/platform%2Finternal-lib")) {
        // Even if an upstream proxy returns internal metadata, external user is strictly blocked
        return new Response(
          JSON.stringify({ id: 101, path_with_namespace: "platform/internal-lib", visibility: "internal" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/v4/projects/platform%2Fpublic-sdk")) {
        return new Response(
          JSON.stringify({ id: 102, path_with_namespace: "platform/public-sdk", visibility: "public" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const provider = new GitLabProvider({ baseUrl: "https://gitlab.corp", fetchImpl: mockFetch });
    const ctx = await provider.authenticate("ext-token", repos);
    expect([...(ctx?.allowedRepos ?? [])]).toEqual(["platform/public-sdk"]);
  });

  it("handles inverted line ranges and rejects binary files in sliceTextLines", () => {
    const res = sliceTextLines("trade/order", "abc1234", "a.java", "l1\nl2\nl3\nl4\nl5", 4, 2, 100, "main");
    expect(res.startLine).toBe(4);
    expect(res.endLine).toBe(4);
    expect(res.content).toBe("4: l4");

    expect(() =>
      sliceTextLines("trade/order", "abc1234", "bin.dat", "hello\0world", 1, 10, 100)
    ).toThrow(/Binary file/);
  });

  it("preserves trackedBranches and enabled flag during discovery merge", () => {
    const existing: RepoConfig[] = [
      {
        id: "trade/order-service",
        provider: "gitlab",
        defaultBranch: "main",
        trackedBranches: ["main", "develop", "release/*"],
        enabled: false,
      },
    ];
    const discovered: RepoConfig[] = [
      {
        id: "trade/order-service",
        provider: "gitlab",
        defaultBranch: "main",
        description: "from gitlab",
      },
    ];
    const merged = mergeRepoConfigs(existing, discovered, false);
    expect(merged[0].trackedBranches).toEqual(["main", "develop", "release/*"]);
    expect(merged[0].enabled).toBe(false);
  });

  it("caps PermissionCache size and prevents empty env vars from disabling rate limits", () => {
    const cache = new PermissionCache(60_000, 100);
    for (let i = 0; i < 150; i++) {
      cache.set(`k-${i}`, { userId: `u-${i}`, provider: "static", allowedRepos: new Set() });
    }
    expect(cache.get("k-0")).toBeUndefined();
    expect(cache.get("k-149")?.userId).toBe("u-149");

    const cfg = loadAppConfig({ RATE_LIMIT_RPM: "", PORT: "not-a-number" });
    expect(cfg.rateLimitRpm).toBe(120);
    expect(cfg.port).toBe(8071);
  });

  describe("Admin HTTP hardening", () => {
    let tmpDir: string;
    let baseUrl: string;
    let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
    let scipStore: ScipIndexStore;
    let registry: RepoRegistry;

    beforeAll(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sec-reg-"));
      const reposConfigPath = path.join(tmpDir, "repos.json");
      const scipDir = path.join(tmpDir, "scip");
      const initialRepos: RepoConfig[] = [{ id: "trade/order-service", provider: "local" }];
      fs.writeFileSync(reposConfigPath, JSON.stringify({ repos: initialRepos }), "utf8");

      const config = loadAppConfig({
        PORT: "0",
        REPOS_DIR: path.join(tmpDir, "repos"),
        SCIP_DIR: scipDir,
        REPOS_CONFIG_PATH: reposConfigPath,
        ADMIN_USERNAME: "admin",
        ADMIN_PASSWORD: "S3cure!Pass",
        ADMIN_TOKEN: "top-secret-admin",
        AUTH_PROVIDERS: "static",
      });
      registry = new RepoRegistry(config.reposDir, initialRepos);
      scipStore = new ScipIndexStore(scipDir);
      const authService = new AuthService(
        [
          new StaticAuthProvider([
            { token: "dev-token-123", userId: "alice", username: "alice", repos: ["root/test"] },
          ]),
        ],
        () => registry.getAllConfigs()
      );
      const searchService = new SearchService(
        "ripgrep",
        new ZoektSearchBackend("http://127.0.0.1:6070", registry),
        new LocalSearchBackend(registry)
      );
      const auditLogger = new AuditLogger(() => {});
      auditLogger.log(
        { userId: "alice", provider: "static", allowedRepos: new Set(["root/test"]) },
        "search_code",
        ["root/test"],
        true,
        12,
        3
      );
      const app = createApp({
        config,
        registry,
        authService,
        searchService,
        audit: auditLogger,
        scipStore,
      });

      await new Promise<void>((resolve) => {
        serverHandle = app.listen(0, "127.0.0.1", () => {
          baseUrl = `http://127.0.0.1:${(serverHandle.address() as AddressInfo).port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => serverHandle.close(() => resolve()));
      scipStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("rejects traversal IDs and javascript: wikiUrl, and cleans up SCIP index on delete", async () => {
      // Admin overview is accessible without admin token while admin-token auth is disabled
      const overviewRes = await fetch(`${baseUrl}/admin/api/overview`);
      expect(overviewRes.status).toBe(200);

      // Traversal repo ID rejected
      const badId = await fetch(`${baseUrl}/admin/api/repos`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Token": "top-secret-admin" },
        body: JSON.stringify({ id: "../../etc/passwd", provider: "local" }),
      });
      expect(badId.status).toBe(400);

      // javascript: wikiUrl rejected
      const badWiki = await fetch(`${baseUrl}/admin/api/repos`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Token": "top-secret-admin" },
        body: JSON.stringify({
          id: "trade/xss-test",
          provider: "local",
          wikiUrl: "javascript:alert(1)",
        }),
      });
      expect(badWiki.status).toBe(400);

      // Deleting a repo also cleans up its SCIP index
      scipStore.importScipBuffer(
        "trade/order-service",
        encodeScipBinary({
          documents: [
            {
              relativePath: "Order.java",
              occurrences: [{ line: 1, col: 0, symbol: "scip-java m p 1 Order#", symbolRoles: SCIP_ROLE_DEFINITION }],
              symbols: [],
            },
          ],
        }),
        "abc1234"
      );
      expect(scipStore.hasIndex("trade/order-service")).toBe(true);

      const delRes = await fetch(`${baseUrl}/admin/api/repos?id=trade/order-service`, {
        method: "DELETE",
        headers: { "X-Admin-Token": "top-secret-admin" },
      });
      expect(delRes.status).toBe(200);
      expect(scipStore.hasIndex("trade/order-service")).toBe(false);

      // URL-only onboarding auto-derives readable repo ID & provider without requiring id/provider
      const autoAddRes = await fetch(`${baseUrl}/admin/api/repos`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Token": "top-secret-admin" },
        body: JSON.stringify({
          remoteUrl: "http://localhost:8929/root/test",
        }),
      });
      expect(autoAddRes.status).toBe(201);
      const autoAddJson = (await autoAddRes.json()) as any;
      expect(autoAddJson.repo.id).toBe("root/test");
      expect(autoAddJson.repo.provider).toBe("gitlab");

      // Explicit trackedBranches does NOT forcibly include defaultBranch when user excludes it
      const selectiveRes = await fetch(`${baseUrl}/admin/api/repos`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Token": "top-secret-admin" },
        body: JSON.stringify({
          remoteUrl: "http://localhost:8929/team/selective-scan",
          defaultBranch: "main",
          trackedBranches: ["release/2.0"],
        }),
      });
      expect(selectiveRes.status).toBe(201);
      const selectiveJson = (await selectiveRes.json()) as any;
      expect(selectiveJson.repo.defaultBranch).toBe("main");
      expect(selectiveJson.repo.trackedBranches).toEqual(["release/2.0"]);
    });

    it("enforces Guest read-only vs Admin Cookie session RBAC, Basic Auth SCIP upload, and self-service MCP token tester", async () => {
      // 1. Root `/` serves the unified Web Service Portal HTML with Search, MCP Onboarding, Login Modal & exact 11 MCP tools
      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(200);
      const rootHtml = await rootRes.text();
      expect(rootHtml).toContain('id="view-connect"');
      expect(rootHtml).toContain('id="view-search"');
      expect(rootHtml).toContain('id="loginModal"');
      for (const realTool of [
        "list_repos",
        "list_branches",
        "get_repo_tree",
        "search_code",
        "get_file_symbols",
        "find_symbol",
        "get_call_graph",
        "read_file",
        "git_log",
        "git_blame",
        "git_diff",
      ]) {
        expect(rootHtml).toContain(realTool);
      }
      expect(rootHtml).not.toContain("get_file_outline");
      expect(rootHtml).not.toContain("get_recent_commits");
      expect(rootHtml).not.toContain("get_git_blame");

      // 1a. Static frontend assets served cleanly under /assets
      const cssRes = await fetch(`${baseUrl}/assets/styles.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("content-type")).toContain("text/css");
      const jsRes = await fetch(`${baseUrl}/assets/js/graph.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toContain("javascript");

      // 1b. Webhook rejects anonymous calls when WEBHOOK_SECRET is empty (prevents DoS syncAll triggers)
      const anonWebhookRes = await fetch(`${baseUrl}/webhooks/git`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ syncAll: true }),
      });
      expect(anonWebhookRes.status).toBe(403);

      // 2. Guest can read overview, but receives role=guest and empty audit logs (redacted)
      const guestOverviewRes = await fetch(`${baseUrl}/admin/api/overview`);
      expect(guestOverviewRes.status).toBe(200);
      const guestOverview = (await guestOverviewRes.json()) as any;
      expect(guestOverview.auth.role).toBe("guest");
      expect(guestOverview.audit).toEqual([]);

      // 3. Guest is blocked (401 ADMIN_AUTH_REQUIRED) on write & audit endpoints
      const guestWriteRes = await fetch(`${baseUrl}/admin/api/repos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remoteUrl: "http://localhost:8929/team/unauthorized" }),
      });
      expect(guestWriteRes.status).toBe(401);
      const guestWriteJson = (await guestWriteRes.json()) as any;
      expect(guestWriteJson.code).toBe("ADMIN_AUTH_REQUIRED");

      const guestAuditRes = await fetch(`${baseUrl}/admin/api/audit`);
      expect(guestAuditRes.status).toBe(401);

      // 4. Wrong admin password rejected
      const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "wrong-password" }),
      });
      expect(badLoginRes.status).toBe(401);

      // 5. Valid admin login issues signed HttpOnly cmcp_session cookie
      const okLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "S3cure!Pass" }),
      });
      expect(okLoginRes.status).toBe(200);
      const setCookie = okLoginRes.headers.get("set-cookie") || "";
      expect(setCookie).toContain("cmcp_session=");
      expect(setCookie).toContain("HttpOnly");
      const cookiePair = setCookie.split(";")[0];

      // 6. Session cookie unlocks admin role & audit logs
      const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookiePair } });
      const meJson = (await meRes.json()) as any;
      expect(meJson.role).toBe("admin");
      expect(meJson.username).toBe("admin");
      expect(meJson.usingDefaultPassword).toBe(false);

      const adminOverviewRes = await fetch(`${baseUrl}/admin/api/overview`, {
        headers: { Cookie: cookiePair },
      });
      const adminOverview = (await adminOverviewRes.json()) as any;
      expect(adminOverview.auth.role).toBe("admin");
      expect(adminOverview.audit.length).toBeGreaterThanOrEqual(1);

      const adminAuditRes = await fetch(`${baseUrl}/admin/api/audit`, {
        headers: { Cookie: cookiePair },
      });
      expect(adminAuditRes.status).toBe(200);

      // 7. HTTP Basic Auth also authorizes headless CLI SCIP uploads
      const basicAuth = "Basic " + Buffer.from("admin:S3cure!Pass").toString("base64");
      const basicScipRes = await fetch(`${baseUrl}/admin/scip/upload?repo=root/test&sha=1122334`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          Authorization: basicAuth,
        },
        body: Buffer.from(
          encodeScipBinary({
            documents: [
              {
                relativePath: "Main.cpp",
                occurrences: [
                  { line: 1, col: 0, symbol: "scip-clang cxx . . main().", symbolRoles: SCIP_ROLE_DEFINITION },
                ],
                symbols: [],
              },
            ],
          })
        ),
      });
      expect(basicScipRes.status).toBe(200);

      // 8. Logout clears cookie
      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST" });
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get("set-cookie") || "").toContain("Max-Age=0");

      // 9. Self-service MCP Token Tester verifies exact user ACL without leaking unauthorized repos
      const badTokRes = await fetch(`${baseUrl}/api/mcp/test-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "invalid-tok" }),
      });
      expect(badTokRes.status).toBe(401);

      const okTokRes = await fetch(`${baseUrl}/api/mcp/test-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "dev-token-123" }),
      });
      expect(okTokRes.status).toBe(200);
      const okTokJson = (await okTokRes.json()) as any;
      expect(okTokJson.ok).toBe(true);
      expect(okTokJson.userId).toBe("alice");
      expect(okTokJson.provider).toBe("static");
      expect(okTokJson.allowedRepos).toEqual(["root/test"]);
      expect(okTokJson.allowedCount).toBe(1);
      expect(okTokJson.deniedCount).toBe(1);

      // 10. Portal Online Symbol Search + Cross-Platform Compilation Diff & Safe Snippet Preview
      const repoDiskDir = path.join(tmpDir, "repos", "root", "test");
      fs.mkdirSync(path.join(repoDiskDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDiskDir, "src", "hal.cpp"),
        "// HAL driver\nvoid initQnxChannel() {\n  return;\n}\n",
        "utf8"
      );
      fs.writeFileSync(path.join(repoDiskDir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
      registry.invalidateCache();

      // Import QNX (defines initQnxChannel) and Android (does NOT define initQnxChannel)
      scipStore.importScipBuffer(
        "root/test",
        encodeScipBinary({
          documents: [
            {
              relativePath: "src/hal.cpp",
              occurrences: [
                {
                  line: 1,
                  col: 5,
                  symbol: "cxx . . $ hal/initQnxChannel().",
                  symbolRoles: SCIP_ROLE_DEFINITION,
                },
              ],
              symbols: [{ symbol: "cxx . . $ hal/initQnxChannel().", displayName: "initQnxChannel", documentation: [] }],
            },
          ],
        }),
        "1122334",
        "main",
        "qnx"
      );
      scipStore.importScipBuffer(
        "root/test",
        encodeScipBinary({
          documents: [
            {
              relativePath: "src/android_hal.cpp",
              occurrences: [
                {
                  line: 0,
                  col: 5,
                  symbol: "cxx . . $ hal/initAndroidBinder().",
                  symbolRoles: SCIP_ROLE_DEFINITION,
                },
              ],
              symbols: [{ symbol: "cxx . . $ hal/initAndroidBinder().", displayName: "initAndroidBinder", documentation: [] }],
            },
          ],
        }),
        "1122334",
        "main",
        "android"
      );

      const symSearchRes = await fetch(
        `${baseUrl}/api/portal/search?q=initQnxChannel&mode=symbol`
      );
      expect(symSearchRes.status).toBe(200);
      const symSearch = (await symSearchRes.json()) as any;
      expect(symSearch.count).toBeGreaterThanOrEqual(1);
      expect(symSearch.platformMatrix).toHaveLength(1);
      expect(symSearch.platformMatrix[0].compiledIn.map((c: any) => c.variant)).toContain("qnx");
      expect(symSearch.platformMatrix[0].notCompiledIn).toContain("android");

      const snipRes = await fetch(
        `${baseUrl}/api/portal/snippet?repo=root/test&path=src/hal.cpp&line=2&context=3`
      );
      expect(snipRes.status).toBe(200);
      const snipJson = (await snipRes.json()) as any;
      expect(snipJson.lines.some((l: any) => l.text.includes("initQnxChannel"))).toBe(true);

      // Sensitive file is strictly blocked on /api/portal/snippet
      const envSnipRes = await fetch(
        `${baseUrl}/api/portal/snippet?repo=root/test&path=.env&line=1`
      );
      expect(envSnipRes.status).toBe(403);
    });

    it("persists AuditLogger entries across restarts in SQLite WAL", () => {
      const dbPath = path.join(tmpDir, "audit-persist.sqlite");
      const first = new AuditLogger(() => {}, 50, { dbPath });
      first.log(
        { userId: "u1", provider: "gitlab", allowedRepos: new Set(["r/a"]) },
        "read_file",
        ["r/a"],
        true,
        15,
        42,
        { path: "src/App.java" }
      );
      first.log(
        { userId: "u2", provider: "github", allowedRepos: new Set() },
        "search_code",
        ["r/secret"],
        false,
        3,
        0,
        { error: "denied" }
      );
      first.close();

      // Reopen a brand-new AuditLogger on the same SQLite database (simulates server restart)
      const reopened = new AuditLogger(() => {}, 50, { dbPath });
      const rows = reopened.getRecent(10);
      reopened.close();
      expect(rows).toHaveLength(2);
      expect(rows[0].tool).toBe("search_code");
      expect(rows[0].allowed).toBe(false);
      expect(rows[1].tool).toBe("read_file");
      expect(rows[1].userId).toBe("u1");
      expect(rows[1].resultCount).toBe(42);
    });

    it("syncs ONLY tracked branches with shallow depth (--depth 1, --no-tags) and prunes untracked refs", async () => {
      const syncTmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-gitsync-"));
      try {
        const bareDir = path.join(syncTmp, "remote.git");
        const workDir = path.join(syncTmp, "seed");
        const targetReposDir = path.join(syncTmp, "repos");

        execFileSync("git", ["init", "--bare", bareDir], { stdio: "ignore" });
        execFileSync("git", ["init", "-b", "main", workDir], { stdio: "ignore" });
        execFileSync("git", ["-C", workDir, "config", "user.name", "Bot"], { stdio: "ignore" });
        execFileSync("git", ["-C", workDir, "config", "user.email", "bot@example.com"], { stdio: "ignore" });

        // Create 3 commits on main + tag v1.0.0
        for (let i = 1; i <= 3; i++) {
          fs.writeFileSync(path.join(workDir, "main.txt"), `v${i}\n`, "utf8");
          execFileSync("git", ["-C", workDir, "add", "."], { stdio: "ignore" });
          execFileSync("git", ["-C", workDir, "commit", "-m", `commit ${i}`], { stdio: "ignore" });
        }
        execFileSync("git", ["-C", workDir, "tag", "v1.0.0"], { stdio: "ignore" });

        // Create tracked release/2.0 plus two untracked personal branches
        for (const br of ["release/2.0", "feature/untracked-a", "feature/untracked-b"]) {
          execFileSync("git", ["-C", workDir, "checkout", "-b", br, "main"], { stdio: "ignore" });
          fs.writeFileSync(path.join(workDir, `${br.replace("/", "_")}.txt`), br, "utf8");
          execFileSync("git", ["-C", workDir, "add", "."], { stdio: "ignore" });
          execFileSync("git", ["-C", workDir, "commit", "-m", `branch ${br}`], { stdio: "ignore" });
        }
        execFileSync("git", ["-C", workDir, "remote", "add", "origin", bareDir], { stdio: "ignore" });
        execFileSync("git", ["-C", workDir, "push", "--all", "origin"], { stdio: "ignore" });
        execFileSync("git", ["-C", workDir, "push", "--tags", "origin"], { stdio: "ignore" });
        execFileSync("git", ["-C", bareDir, "symbolic-ref", "HEAD", "refs/heads/main"], { stdio: "ignore" });

        const repoCfg: RepoConfig = {
          id: "team/shallow-app",
          provider: "gitlab",
          remoteUrl: bareDir,
          defaultBranch: "main",
          trackedBranches: ["main", "release/*"],
        };
        const reg = new RepoRegistry(targetReposDir, [repoCfg]);
        const cfg = loadAppConfig({ REPOS_DIR: targetReposDir, GIT_FETCH_DEPTH: "1" });

        const cloneRes = await syncRepository(repoCfg, reg, cfg);
        expect(cloneRes.status).toBe("cloned");
        expect(cloneRes.detectedDefaultBranch).toBe("main");

        const localDir = reg.getRepoAbsPath(repoCfg);
        const listOriginRefs = () =>
          execFileSync(
            "git",
            ["-C", localDir, "for-each-ref", "--format=%(refname)", "refs/remotes/origin"],
            { encoding: "utf8" }
          )
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s && s !== "refs/remotes/origin/HEAD")
            .map((s) => s.replace(/^refs\/remotes\//, ""))
            .sort();

        expect(listOriginRefs()).toEqual(["origin/main", "origin/release/2.0"]);

        // Depth 1: only 1 commit fetched on origin/main (not all 3) and zero tags fetched
        const commitCount = Number(
          execFileSync("git", ["-C", localDir, "rev-list", "--count", "refs/remotes/origin/main"], {
            encoding: "utf8",
          }).trim()
        );
        expect(commitCount).toBe(1);
        const tags = execFileSync("git", ["-C", localDir, "tag", "-l"], { encoding: "utf8" }).trim();
        expect(tags).toBe("");

        // Narrowing trackedBranches to ["main"] prunes origin/release/2.0 on next sync
        const narrowedCfg: RepoConfig = { ...repoCfg, trackedBranches: ["main"] };
        const updateRes = await syncRepository(narrowedCfg, reg, cfg);
        expect(updateRes.status).toBe("updated");
        expect(listOriginRefs()).toEqual(["origin/main"]);
      } finally {
        fs.rmSync(syncTmp, { recursive: true, force: true });
      }
    });
  });
});
