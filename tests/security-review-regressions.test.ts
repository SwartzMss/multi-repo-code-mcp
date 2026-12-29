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
import { renderAdminUiHtml } from "../src/http/adminUi.js";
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
} from "../src/sync/gitSync.js";
import type { RepoConfig } from "../src/types.js";

describe("Code review security & edge-case regressions", () => {
  it("renders syntactically valid client-side JavaScript in Admin UI without native alert/confirm", () => {
    const html = renderAdminUiHtml(true);
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(match).toBeTruthy();
    // Parse rendered JS with V8 Function constructor to catch any template-literal escaping bugs
    expect(() => new Function(match![1])).not.toThrow();
    // Ensure no browser-native alert/confirm/prompt popups are used
    expect(match![1]).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
    // Ensure manual provider, visibility, localPath, and ID fields have been removed from Admin UI
    expect(html).not.toContain('id="fProvider"');
    expect(html).not.toContain('id="filterProvider"');
    expect(html).not.toContain('id="fId"');
    expect(html).not.toContain('id="fVisibility"');
    expect(html).not.toContain('id="fLocalPath"');
    // Ensure 4 distinct workspace views exist
    expect(html).toContain('id="view-overview"');
    expect(html).toContain('id="view-repos"');
    expect(html).toContain('id="view-graph"');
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
      if (url.includes("/api/v4/projects")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
        ADMIN_TOKEN: "top-secret-admin",
        AUTH_PROVIDERS: "static",
      });
      const registry = new RepoRegistry(config.reposDir, initialRepos);
      scipStore = new ScipIndexStore(scipDir);
      const authService = new AuthService([new StaticAuthProvider([])], () => registry.getAllConfigs());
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

    it("rejects query-string admin token on non-SSE endpoints, traversal IDs, and javascript: wikiUrl", async () => {
      // Query param ?token= must NOT work on /admin/api/overview
      const queryAuth = await fetch(`${baseUrl}/admin/api/overview?token=top-secret-admin`);
      expect(queryAuth.status).toBe(401);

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
  });
});
