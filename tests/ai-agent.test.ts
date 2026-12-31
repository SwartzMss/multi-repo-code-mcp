import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AiAgentService, extractJsonObjectFromLlmText } from "../src/ai/aiAgentService.js";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { CallGraphStore } from "../src/code/callGraph.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import { ScipIndexStore } from "../src/code/scipStore.js";
import { loadAppConfig } from "../src/config.js";
import { createApp } from "../src/http/createApp.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import { RemoteNodesStore } from "../src/remote/remoteNodesStore.js";
import {
  RemoteScipRunner,
  type RemoteSshSession,
  type RemoteSshTransport,
} from "../src/remote/remoteScipRunner.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { ZoektSearchBackend } from "../src/search/zoektBackend.js";
import { AiSettingsStore } from "../src/storage/aiSettingsStore.js";
import { PlatformsStore } from "../src/storage/platformsStore.js";
import type { RepoConfig } from "../src/types.js";

describe("Zero-dependency OpenAI-compatible AI Assistant (config, read-only discovery agent, failure diagnosis)", () => {
  let tmpDir: string;
  let aiSettingsPath: string;
  let baseUrl: string;
  let mockLlmUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let mockLlmServer: http.Server;
  let scipStore: ScipIndexStore;
  let callGraphStore: CallGraphStore;
  let remoteScipRunner: RemoteScipRunner;
  let nodeId: string;
  let failedBindingId: string;
  let capturedAuthHeaders: string[] = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ai-agent-"));
    const reposConfigPath = path.join(tmpDir, "repos.json");
    const remoteNodesPath = path.join(tmpDir, "remote-nodes.json");
    aiSettingsPath = path.join(tmpDir, "ai-settings.json");
    const graphsDir = path.join(tmpDir, "graphs");
    const scipDir = path.join(tmpDir, "scip");

    const repos: RepoConfig[] = [
      {
        id: "FWK/lpCanEngine",
        provider: "local",
        defaultBranch: "develop_p35",
        trackedBranches: ["develop_p35"],
      },
    ];
    fs.writeFileSync(reposConfigPath, JSON.stringify({ repos }), "utf8");

    // Local mock OpenAI-compatible `/v1/chat/completions` server
    mockLlmServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c.toString("utf8")));
      req.on("end", () => {
        if (req.headers.authorization) capturedAuthHeaders.push(req.headers.authorization);
        const parsed = JSON.parse(body || "{}") as {
          messages?: Array<{ role: string; content: string | null }>;
          tools?: unknown[];
        };
        const msgs = parsed.messages ?? [];
        const lastMsg = msgs[msgs.length - 1];

        res.setHeader("Content-Type", "application/json");

        // 1. Ping test
        if (msgs.length === 1 && lastMsg?.content?.includes("Reply with OK")) {
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
          return;
        }

        // 2. Failure diagnosis (no tools attached)
        if (!parsed.tools) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content:
                      "<think>analyzing failure</think>\n```json\n" +
                      JSON.stringify({
                        category: "构建脚本错误",
                        rootCause: "构建脚本缺少目标平台参数导致编译退出码 2",
                        suggestedFixes: [
                          "确认平台管理中 8797_qnx 的默认构建命令已传入 $PLATFORM_ALIAS",
                          "检查远端构建环境中的 SDK 环境变量",
                        ],
                        suggestedCommand: "./build.sh $PLATFORM_ALIAS",
                        summary: "远端构建脚本因参数缺失退出",
                      }) +
                      "\n```",
                  },
                },
              ],
            })
          );
          return;
        }

        // 3. Multi-turn read-only discovery agent
        const toolResults = msgs.filter((m) => m.role === "tool");
        if (toolResults.length === 0) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: {
                          name: "list_dir",
                          arguments: JSON.stringify({ path: "/data/p35/lpCanEngine", maxDepth: 1 }),
                        },
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }

        if (toolResults.length === 1) {
          // Try reading build.sh AND also test sensitive file block (.env)
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_2",
                        type: "function",
                        function: {
                          name: "read_file_head",
                          arguments: JSON.stringify({ path: "/data/p35/lpCanEngine/build.sh", maxLines: 40 }),
                        },
                      },
                      {
                        id: "tc_3",
                        type: "function",
                        function: {
                          name: "read_file_head",
                          arguments: JSON.stringify({ path: "/data/p35/lpCanEngine/.env", maxLines: 20 }),
                        },
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }

        // Final structured JSON proposal after reading build.sh
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    projectRoot: "/data/p35/lpCanEngine",
                    buildCommand: "./build.sh $PLATFORM_ALIAS",
                    compdbPath: "out/8797_qnx/compile_commands.json",
                    confidence: "high",
                    summary: "检测到 CMake 封装脚本 build.sh，产物位于 out/8797_qnx",
                    evidence: ["存在 /data/p35/lpCanEngine/build.sh", "存在 CMakeLists.txt"],
                  }),
                },
              },
            ],
          })
        );
      });
    });

    await new Promise<void>((resolve) => mockLlmServer.listen(0, "127.0.0.1", () => resolve()));
    mockLlmUrl = `http://127.0.0.1:${(mockLlmServer.address() as AddressInfo).port}/v1`;

    const mockTransport: RemoteSshTransport = {
      async connect() {
        const session: RemoteSshSession = {
          async exec(command) {
            if (command.includes('printf \'%s\' "$HOME"')) return { code: 0, stdout: "/home/dev", stderr: "" };
            if (command.includes("find '/data/p35/lpCanEngine'")) {
              return {
                code: 0,
                stdout: "/data/p35/lpCanEngine/CMakeLists.txt\n/data/p35/lpCanEngine/build.sh\n/data/p35/lpCanEngine/out\n",
                stderr: "",
              };
            }
            if (command.includes("head -n") && command.includes("build.sh")) {
              return {
                code: 0,
                stdout: "#!/bin/bash\ncmake -B out/$1 -DCMAKE_EXPORT_COMPILE_COMMANDS=ON\ncmake --build out/$1\n",
                stderr: "",
              };
            }
            if (command.includes("SCIP_READY")) return { code: 0, stdout: "SCIP_READY\n", stderr: "" };
            if (command.includes("./failing_build.sh")) {
              return { code: 2, stdout: "", stderr: "fatal: missing platform arg\n" };
            }
            return { code: 0, stdout: "", stderr: "" };
          },
          async uploadBuffer() {},
          async downloadBuffer() {
            return Buffer.from("[]", "utf8");
          },
          close() {},
        };
        return session;
      },
    };

    const config = loadAppConfig({
      PORT: "0",
      REPOS_DIR: path.join(tmpDir, "repos"),
      SCIP_DIR: scipDir,
      GRAPHS_DIR: graphsDir,
      REPOS_CONFIG_PATH: reposConfigPath,
      REMOTE_NODES_CONFIG_PATH: remoteNodesPath,
      AI_SETTINGS_PATH: aiSettingsPath,
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: "AdminPassword!23",
      AUTH_PROVIDERS: "static",
    });

    const registry = new RepoRegistry(config.reposDir, repos);
    scipStore = new ScipIndexStore(scipDir);
    callGraphStore = new CallGraphStore(graphsDir);
    const remoteNodesStore = new RemoteNodesStore(remoteNodesPath, config.adminSessionSecret);
    const platformsStore = new PlatformsStore(path.join(tmpDir, "platforms.json"));
    platformsStore.upsert({ name: "8797 QNX", alias: "8797_qnx" });

    const aiSettingsStore = new AiSettingsStore(aiSettingsPath, config.adminSessionSecret);
    const aiAgentService = new AiAgentService(aiSettingsStore, {
      remoteNodesStore,
      registry,
      platformsStore,
      transport: mockTransport,
    });

    remoteScipRunner = new RemoteScipRunner(remoteNodesStore, scipStore, {
      transport: mockTransport,
      getRepoConfig: (id) => registry.getConfig(id),
      platformsStore,
    });

    const node = remoteNodesStore.upsertNode({
      name: "qnx-build-01",
      platform: "qnx",
      host: "10.0.0.9",
      username: "dev",
      authType: "password",
      secret: "pw",
      scipClangPath: "/opt/scip-clang",
    });
    nodeId = node.id;
    const binding = remoteNodesStore.upsertBinding({
      repoId: "FWK/lpCanEngine",
      nodeId,
      branch: "develop_p35",
      variant: "8797_qnx",
      autoGitPull: false,
      remoteBuildCommand: "./failing_build.sh",
    });
    failedBindingId = binding.id;

    const authService = new AuthService(
      [new StaticAuthProvider([{ token: "tok-1", userId: "dev", repos: ["*"] }])],
      () => registry.getAllConfigs()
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
      remoteNodesStore,
      remoteScipRunner,
      platformsStore,
      aiSettingsStore,
      aiAgentService,
    });

    await new Promise<void>((resolve) => {
      serverHandle = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(serverHandle.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    remoteScipRunner?.stop();
    if (serverHandle) await new Promise<void>((resolve) => serverHandle.close(() => resolve()));
    if (mockLlmServer) await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
    scipStore?.close();
    callGraphStore?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extracts JSON robustly from raw, fenced, and <think>-wrapped model responses", () => {
    expect(extractJsonObjectFromLlmText('{"ok":true}')).toEqual({ ok: true });
    expect(
      extractJsonObjectFromLlmText('<think>step 1</think>\n```json\n{"buildCommand":"./build.sh"}\n```')
    ).toEqual({ buildCommand: "./build.sh" });
  });

  it("enforces admin auth, encrypts API key, runs read-only discovery agent (blocking .env), and diagnoses failed SCIP job", async () => {
    // 1. Guest strictly blocked
    expect((await fetch(`${baseUrl}/admin/api/ai-config`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/admin/api/ai/discover`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "module", nodeId }),
        })
      ).status
    ).toBe(401);

    // 2. Admin login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPassword!23" }),
    });
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    // 3. Save AI config with API key -> encrypted on disk, redacted in response
    const saveRes = await fetch(`${baseUrl}/admin/api/ai-config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        enabled: true,
        baseUrl: mockLlmUrl,
        model: "qwen2.5-coder:32b",
        apiKey: "sk-intranet-secret-9999",
        maxSteps: 6,
        timeoutMs: 30_000,
      }),
    });
    expect(saveRes.status).toBe(200);
    const savedCfg = ((await saveRes.json()) as any).config;
    expect(savedCfg.hasApiKey).toBe(true);
    expect(savedCfg.apiKey).toBeUndefined();
    expect(savedCfg.encryptedApiKey).toBeUndefined();
    const rawDisk = fs.readFileSync(aiSettingsPath, "utf8");
    expect(rawDisk).not.toContain("sk-intranet-secret-9999");
    expect(rawDisk).toContain("enc:v1:");

    // 4. Test LLM connectivity
    const testRes = await fetch(`${baseUrl}/admin/api/ai/test`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as any;
    expect(testJson.ok).toBe(true);
    expect(testJson.reply).toBe("OK");
    expect(capturedAuthHeaders).toContain("Bearer sk-intranet-secret-9999");

    // 5. Run read-only discovery agent -> inspects dir & build.sh, blocks .env, returns proposal
    const discRes = await fetch(`${baseUrl}/admin/api/ai/discover`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        mode: "module",
        nodeId,
        repoId: "FWK/lpCanEngine",
        variant: "8797_qnx",
        hintDir: "/data/p35/lpCanEngine",
      }),
    });
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as any;
    expect(discJson.ok).toBe(true);
    expect(discJson.stepsUsed).toBe(3);
    expect(discJson.proposal.projectRoot).toBe("/data/p35/lpCanEngine");
    expect(discJson.proposal.buildCommand).toBe("./build.sh $PLATFORM_ALIAS");
    expect(discJson.proposal.compdbPath).toBe("out/8797_qnx/compile_commands.json");
    // Verify sensitive file read was strictly blocked by security policy
    const envTrace = discJson.toolTrace.find((t: any) => String(t.args?.path || "").endsWith(".env"));
    expect(envTrace?.preview).toContain("blocked by security policy");

    // 6. Trigger failing SCIP job, then run AI root-cause diagnosis
    const failRunRes = await fetch(`${baseUrl}/admin/api/scip-jobs/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ bindingId: failedBindingId }),
    });
    const failJobId = ((await failRunRes.json()) as any).job.jobId;
    const diagRes = await fetch(`${baseUrl}/admin/api/ai/diagnose-job`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ jobId: failJobId }),
    });
    expect(diagRes.status).toBe(200);
    const diagJson = (await diagRes.json()) as any;
    expect(diagJson.ok).toBe(true);
    expect(diagJson.diagnosis.category).toBe("构建脚本错误");
    expect(diagJson.diagnosis.suggestedFixes.length).toBeGreaterThanOrEqual(2);
    expect(diagJson.diagnosis.suggestedCommand).toBe("./build.sh $PLATFORM_ALIAS");
  });
});
