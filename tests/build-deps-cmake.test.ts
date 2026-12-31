import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { BuildDepsStore } from "../src/code/buildDepsStore.js";
import { CallGraphStore } from "../src/code/callGraph.js";
import { parseCmakeDot, pickBestDepsDotCandidate } from "../src/code/cmakeDotParser.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import { encodeScipBinary, SCIP_ROLE_DEFINITION } from "../src/code/scipProto.js";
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
import type { RepoConfig } from "../src/types.js";

const SAMPLE_QNX_DOT = `
digraph "lpCanEngine" {
node [ fontsize = "12" ];
subgraph clusterLegend {
  label = "Legend";
  "legendNode0" [ label = "Executable", shape = house ];
  "legendNode1" [ label = "Static Library", shape = octagon ];
  "legendNode0" -> "legendNode1" [ style = solid ];
}
"node0" [ label = "can_daemon", shape = house ];
"node1" [ label = "lpCanEngine\\n(lpCan::Engine)", shape = diamond ];
"node2" [ label = "calBase", shape = octagon ];
"node3" [ label = "canHeaders", shape = pentagon ];
"node4" [ label = "qnx_socket", shape = box ];
"node0" -> "node1" // can_daemon -> lpCanEngine (PUBLIC)
"node1" -> "node2" [ style = dotted ] // PRIVATE
"node1" -> "node3" [ style = dashed ] // INTERFACE
"node1" -> "node4" [ style = dotted ] // QNX-only lib
}
`;

const SAMPLE_ANDROID_DOT = `
digraph "lpCanEngine" {
"node0" [ label = "can_daemon", shape = house ];
"node1" [ label = "lpCanEngine", shape = diamond ];
"node2" [ label = "calBase", shape = octagon ];
"node5" [ label = "binder_ndk", shape = box ];
"node0" -> "node1"
"node1" -> "node2" [ style = dotted ]
"node1" -> "node5" [ style = dotted ]
}
`;

async function callMcpTool(baseUrl: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  // Streamable HTTP may return SSE `data: {...}` or raw JSON
  const dataLine = text
    .split(/\r?\n/)
    .find((l) => l.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : text) as {
    result?: { isError?: boolean; content: Array<{ text: string }> };
  };
  return { status: res.status, result: rpc.result };
}

describe("CMake deps.dot parser, BuildDepsStore, remote auto-collection, graph API & MCP get_build_deps", () => {
  let tmpDir: string;
  let baseUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let scipStore: ScipIndexStore;
  let callGraphStore: CallGraphStore;
  let buildDepsStore: BuildDepsStore;
  let remoteScipRunner: RemoteScipRunner;
  const executedCommands: string[] = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-build-deps-"));
    const reposConfigPath = path.join(tmpDir, "repos.json");
    const remoteNodesPath = path.join(tmpDir, "remote-nodes.json");
    const graphsDir = path.join(tmpDir, "graphs");
    const scipDir = path.join(tmpDir, "scip");

    const repos: RepoConfig[] = [
      {
        id: "FWK/lpCanEngine",
        provider: "local",
        defaultBranch: "develop_p35",
        trackedBranches: ["develop_p35"],
      },
      {
        id: "APP/secretApp",
        provider: "local",
        defaultBranch: "main",
        trackedBranches: ["main"],
      },
    ];
    fs.writeFileSync(reposConfigPath, JSON.stringify({ repos }), "utf8");

    const config = loadAppConfig({
      PORT: "0",
      REPOS_DIR: path.join(tmpDir, "repos"),
      SCIP_DIR: scipDir,
      GRAPHS_DIR: graphsDir,
      REPOS_CONFIG_PATH: reposConfigPath,
      REMOTE_NODES_CONFIG_PATH: remoteNodesPath,
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: "AdminPassword!23",
      AUTH_PROVIDERS: "static",
    });

    const registry = new RepoRegistry(config.reposDir, repos);
    scipStore = new ScipIndexStore(scipDir);
    callGraphStore = new CallGraphStore(graphsDir);
    buildDepsStore = new BuildDepsStore(graphsDir);
    const remoteNodesStore = new RemoteNodesStore(remoteNodesPath, config.adminSessionSecret);

    const sampleScip = Buffer.from(
      encodeScipBinary({
        documents: [
          {
            relativePath: "src/main.cpp",
            language: "cpp",
            occurrences: [
              {
                line: 1,
                col: 1,
                endLine: 5,
                symbol: "cxx . . $ main().",
                symbolRoles: SCIP_ROLE_DEFINITION,
              },
            ],
            symbols: [{ symbol: "cxx . . $ main().", displayName: "main", documentation: [] }],
          },
        ],
      })
    );
    const sampleCompdb = Buffer.from(
      JSON.stringify([
        {
          directory: "/home/dev/ws/modules/FWK/lpCanEngine/build_qnx",
          file: "../src/main.cpp",
          command: "g++ -c ../src/main.cpp -o main.o",
        },
      ]),
      "utf8"
    );

    const mockTransport: RemoteSshTransport = {
      async connect() {
        const session: RemoteSshSession = {
          async exec(command) {
            executedCommands.push(command);
            if (command.includes('printf \'%s\' "$HOME"')) return { code: 0, stdout: "/home/dev", stderr: "" };
            if (command.includes("SCIP_READY")) return { code: 0, stdout: "SCIP_READY\n", stderr: "" };
            if (command.includes("compile_commands.json") && command.includes("find ")) {
              return {
                code: 0,
                stdout: "100 /home/dev/ws/modules/FWK/lpCanEngine/build_qnx/compile_commands.json\n",
                stderr: "",
              };
            }
            if (command.includes("-name '*.dot'")) {
              // Simulate no pre-generated deps.dot -> triggers auto `cmake --graphviz` via CMakeCache.txt!
              return { code: 0, stdout: "", stderr: "" };
            }
            if (command.includes("CMakeCache.txt")) {
              return { code: 0, stdout: "CMAKE_OK\n", stderr: "" };
            }
            if (command.includes("cmake --graphviz=")) {
              return { code: 0, stdout: "DOT_OK\n", stderr: "" };
            }
            if (command.includes("rev-parse --short HEAD")) return { code: 0, stdout: "deadbeef\n", stderr: "" };
            if (command.includes("if [ -s")) return { code: 0, stdout: "EXISTS\n", stderr: "" };
            return { code: 0, stdout: "", stderr: "" };
          },
          async uploadBuffer() {},
          async downloadBuffer(remotePath) {
            if (remotePath.endsWith(".json")) return sampleCompdb;
            if (remotePath.endsWith("/deps.dot") || remotePath.endsWith(".deps.dot")) {
              return Buffer.from(SAMPLE_QNX_DOT, "utf8");
            }
            return sampleScip;
          },
          close() {},
        };
        return session;
      },
    };

    remoteScipRunner = new RemoteScipRunner(remoteNodesStore, scipStore, {
      transport: mockTransport,
      buildDepsStore,
      getRepoConfig: (id) => registry.getConfig(id),
    });

    const authService = new AuthService(
      [
        new StaticAuthProvider([
          { token: "tok-fwk", userId: "alice", repos: ["FWK/lpCanEngine"] },
          { token: "tok-app", userId: "bob", repos: ["APP/secretApp"] },
        ]),
      ],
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
      buildDepsStore,
      remoteNodesStore,
      remoteScipRunner,
    });

    // Seed one remote node + binding for auto-collect test
    const node = remoteNodesStore.upsertNode({
      name: "qnx-node",
      platform: "qnx",
      host: "10.0.0.9",
      username: "dev",
      authType: "password",
      secret: "pw",
      scipClangPath: "/opt/scip-clang",
      workDir: "/home/dev/ws",
    });
    remoteNodesStore.upsertBinding({
      repoId: "FWK/lpCanEngine",
      nodeId: node.id,
      branch: "develop_p35",
      variant: "8797_qnx",
      autoGitPull: false,
      remoteBuildCommand: "cmake --build build_qnx",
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
    buildDepsStore?.close();
    scipStore?.close();
    callGraphStore?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses CMake Graphviz DOT accurately, strips legend subgraph, and ranks master .dot candidates", () => {
    const parsed = parseCmakeDot(SAMPLE_QNX_DOT);
    // Legend nodes must NEVER appear in parsed targets
    expect(parsed.targets.some((t) => t.name === "Executable" || t.nodeId.startsWith("legendNode"))).toBe(
      false
    );
    expect(parsed.targets).toHaveLength(5);
    expect(parsed.targets.find((t) => t.name === "can_daemon")).toMatchObject({
      kind: "executable",
      isExternal: false,
    });
    expect(parsed.targets.find((t) => t.name === "lpCanEngine")).toMatchObject({
      kind: "shared_lib",
      isExternal: false,
    });
    expect(parsed.targets.find((t) => t.name === "calBase")).toMatchObject({
      kind: "static_lib",
      isExternal: false,
    });
    expect(parsed.targets.find((t) => t.name === "canHeaders")).toMatchObject({
      kind: "interface_lib",
      isExternal: false,
    });
    expect(parsed.targets.find((t) => t.name === "qnx_socket")).toMatchObject({
      kind: "external",
      isExternal: true,
    });

    expect(parsed.edges).toHaveLength(4);
    expect(parsed.edges.find((e) => e.sourceId === "node0" && e.targetId === "node1")?.linkType).toBe("public");
    expect(parsed.edges.find((e) => e.sourceId === "node1" && e.targetId === "node2")?.linkType).toBe("private");
    expect(parsed.edges.find((e) => e.sourceId === "node1" && e.targetId === "node3")?.linkType).toBe("interface");

    // Multi-line bracketed DOT declarations are parsed cleanly
    const multilineParsed = parseCmakeDot(`
      digraph "multi" {
        "n1" [
          label = "app_bin",
          shape = house
        ];
        "n2" [
          label = "core_lib",
          shape = diamond
        ];
        "n1" -> "n2" [
          style = dashed
        ];
      }
    `);
    expect(multilineParsed.targets).toHaveLength(2);
    expect(multilineParsed.edges).toEqual([{ sourceId: "n1", targetId: "n2", linkType: "interface" }]);

    // Candidate ranking ignores per-target split files and test/third_party noise
    expect(
      pickBestDepsDotCandidate(
        [
          { path: "/ws/build_qnx/deps.dot.lpCanEngine", mtime: 9999 },
          { path: "/ws/build_qnx/deps.dot.calBase.dependers", mtime: 9998 },
          { path: "/ws/third_party/foo/deps.dot", mtime: 9000 },
          { path: "/ws/build_android/deps.dot", mtime: 5000 },
          { path: "/ws/build_qnx/deps.dot", mtime: 4000 },
        ],
        { variant: "qnx", preferDir: "/ws/build_qnx" }
      )
    ).toBe("/ws/build_qnx/deps.dot");
  });

  it("auto-collects CMake deps.dot during remote SCIP job, supports HTTP upload, serves graph mode=deps, and enforces ACL in MCP get_build_deps", async () => {
    // 1. Admin logs in
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPassword!23" }),
    });
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    // 2. Run remote SCIP binding -> auto-generates deps.dot via `cmake --graphviz` and imports into SQLite!
    const nodesRes = await fetch(`${baseUrl}/admin/api/remote-nodes`, { headers: { Cookie: cookie } });
    const bindingId = ((await nodesRes.json()) as any).bindings[0].id;
    const runRes = await fetch(`${baseUrl}/admin/api/scip-jobs/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ bindingId }),
    });
    expect(runRes.status).toBe(200);
    expect(((await runRes.json()) as any).ok).toBe(true);
    expect(executedCommands.some((c) => c.includes("cmake --graphviz="))).toBe(true);
    expect(executedCommands.some((c) => c.startsWith("rm -rf ") && c.includes("-dot"))).toBe(true);
    expect(buildDepsStore.hasDeps("FWK/lpCanEngine", "develop_p35")).toBe(true);

    // 3. Upload second variant (`android`) via POST /admin/build-deps/upload (Guest blocked -> 401; Admin -> 200)
    const guestUpload = await fetch(
      `${baseUrl}/admin/build-deps/upload?repo=FWK/lpCanEngine&branch=develop_p35&variant=android`,
      { method: "POST", headers: { "Content-Type": "text/plain" }, body: SAMPLE_ANDROID_DOT }
    );
    expect(guestUpload.status).toBe(401);

    const adminUpload = await fetch(
      `${baseUrl}/admin/build-deps/upload?repo=FWK/lpCanEngine&branch=develop_p35&variant=android&sha=cafebabe`,
      { method: "POST", headers: { "Content-Type": "text/plain", Cookie: cookie }, body: SAMPLE_ANDROID_DOT }
    );
    expect(adminUpload.status).toBe(200);
    const upJson = (await adminUpload.json()) as any;
    expect(upJson.targetCount).toBe(4);
    expect(upJson.edgeCount).toBe(3);

    // 4. Web Knowledge Graph API `mode=deps` serves CMake target graph + variants + edge linkTypes
    const graphRes = await fetch(
      `${baseUrl}/admin/api/graph?repo=FWK/lpCanEngine&branch=develop_p35&mode=deps&variant=8797_qnx`
    );
    expect(graphRes.status).toBe(200);
    const graphJson = (await graphRes.json()) as any;
    expect(graphJson.indexed).toBe(true);
    expect(graphJson.source).toBe("cmake");
    expect(graphJson.mode).toBe("deps");
    expect(graphJson.availableVariants).toEqual(["8797_qnx", "android"]);
    expect(graphJson.nodes).toHaveLength(5);
    expect(graphJson.edges.some((e: any) => e.kind === "build_dep" && e.linkType === "private")).toBe(true);

    // 5. MCP `get_build_deps` enforces strict per-user ACL (bob cannot query FWK/lpCanEngine)
    const denied = await callMcpTool(baseUrl, "tok-app", "get_build_deps", {
      repo: "FWK/lpCanEngine",
    });
    expect(denied.result?.isError).toBe(true);
    expect(denied.result?.content[0].text).toContain("denied");

    // 6. Authorized user (alice) queries summary + transitive blast radius + cross-platform diff
    const summaryCall = await callMcpTool(baseUrl, "tok-fwk", "get_build_deps", {
      repo: "FWK/lpCanEngine",
      branch: "develop_p35",
      variant: "8797_qnx",
    });
    expect(summaryCall.result?.isError).toBeFalsy();
    const summaryData = JSON.parse(summaryCall.result!.content[0].text);
    expect(summaryData.available).toBe(true);
    expect(summaryData.targetsSummary.executables).toEqual(["can_daemon"]);
    expect(summaryData.targetsSummary.sharedLibs).toEqual(["lpCanEngine"]);

    // Query `calBase` -> transitiveDependents includes BOTH `lpCanEngine` and `can_daemon`!
    const impactCall = await callMcpTool(baseUrl, "tok-fwk", "get_build_deps", {
      repo: "FWK/lpCanEngine",
      branch: "develop_p35",
      variant: "8797_qnx",
      target: "calBase",
    });
    const impactData = JSON.parse(impactCall.result!.content[0].text);
    expect(impactData.target.transitiveDependents).toEqual(["can_daemon", "lpCanEngine"]);

    // Query `lpCanEngine` -> platformDiff contrasts `8797_qnx` vs `android`!
    const diffCall = await callMcpTool(baseUrl, "tok-fwk", "get_build_deps", {
      repo: "FWK/lpCanEngine",
      branch: "develop_p35",
      variant: "8797_qnx",
      target: "lpCanEngine",
    });
    const diffData = JSON.parse(diffCall.result!.content[0].text);
    expect(diffData.target.platformDiff).toEqual([
      {
        otherVariant: "android",
        onlyInCurrent: ["canHeaders", "qnx_socket"],
        onlyInOther: ["binder_ndk"],
      },
    ]);
  });
});
