import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLogger } from "../src/auth/audit.js";
import { AuthService } from "../src/auth/authService.js";
import { CallGraphStore } from "../src/code/callGraph.js";
import { RepoRegistry } from "../src/code/repoRegistry.js";
import { encodeScipBinary, SCIP_ROLE_DEFINITION, SCIP_ROLE_READ_ACCESS } from "../src/code/scipProto.js";
import { ScipIndexStore } from "../src/code/scipStore.js";
import { loadAppConfig } from "../src/config.js";
import { createApp } from "../src/http/createApp.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import {
  decryptNodeSecret,
  encryptNodeSecret,
  RemoteNodesStore,
} from "../src/remote/remoteNodesStore.js";
import {
  RemoteScipRunner,
  shellQuote,
  type RemoteSshSession,
  type RemoteSshTransport,
} from "../src/remote/remoteScipRunner.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { ZoektSearchBackend } from "../src/search/zoektBackend.js";
import type { RepoConfig } from "../src/types.js";

describe("Remote Linux Build Nodes & One-Click SSH/SFTP SCIP L2 Runner", () => {
  let tmpDir: string;
  let baseUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let scipStore: ScipIndexStore;
  let callGraphStore: CallGraphStore;
  let remoteNodesPath: string;
  const executedCommands: string[] = [];
  const uploadedPaths: string[] = [];

  const sampleScipPayload = Buffer.from(
    encodeScipBinary({
      documents: [
        {
          relativePath: "src/can_engine.cpp",
          language: "cpp",
          occurrences: [
            {
              line: 10,
              col: 8,
              endLine: 30,
              symbol: "cxx . . $ can/CanEngine#onFrame(a1b2).",
              symbolRoles: SCIP_ROLE_DEFINITION,
            },
            {
              line: 18,
              col: 4,
              symbol: "cxx . . $ hal/QnxDriver#tx(c3d4).",
              symbolRoles: SCIP_ROLE_READ_ACCESS,
            },
          ],
          symbols: [
            {
              symbol: "cxx . . $ can/CanEngine#onFrame(a1b2).",
              displayName: "onFrame",
              documentation: ["void CanEngine::onFrame()"],
            },
          ],
        },
        {
          relativePath: "src/qnx_driver.cpp",
          language: "cpp",
          occurrences: [
            {
              line: 5,
              col: 8,
              endLine: 15,
              symbol: "cxx . . $ hal/QnxDriver#tx(c3d4).",
              symbolRoles: SCIP_ROLE_DEFINITION,
            },
          ],
          symbols: [
            {
              symbol: "cxx . . $ hal/QnxDriver#tx(c3d4).",
              displayName: "tx",
              documentation: ["QNX CAN TX"],
            },
          ],
        },
      ],
    })
  );

  const mockTransport: RemoteSshTransport = {
    async connect(_node, creds) {
      if (creds.secret !== "super-secret-ssh-pass") {
        throw new Error("SSH Authentication failed");
      }
      const session: RemoteSshSession = {
        async exec(command, onLine) {
          executedCommands.push(command);
          if (command.includes("uname -srm")) {
            return {
              code: 0,
              stdout: [
                "OS:Linux 5.15.0 x86_64",
                "GLIBC:ldd (Ubuntu GLIBC 2.35-0ubuntu3) 2.35",
                "NODE:v22.14.0",
                "SCIP:OK",
                "SYSROOT:OK",
              ].join("\n"),
              stderr: "",
            };
          }
          if (command.includes("rev-parse --short HEAD")) {
            return { code: 0, stdout: "af611ad\n", stderr: "" };
          }
          if (command.includes("qnx-scip-index.mjs")) {
            onLine?.("[1/3] 转换 compile_commands.json 完成 (450/499)", "stdout");
            onLine?.("[2/3] scip-clang 索引完成", "stdout");
            onLine?.("[3/3] 产物已写入 index.scip", "stdout");
            return { code: 0, stdout: "done\n", stderr: "" };
          }
          if (command.includes("if [ -s")) {
            return { code: 0, stdout: "EXISTS\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
        async uploadBuffer(remotePath, data) {
          expect(data.length).toBeGreaterThan(1000);
          uploadedPaths.push(remotePath);
        },
        async downloadBuffer(_remotePath) {
          return sampleScipPayload;
        },
        close() {},
      };
      return session;
    },
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-remote-scip-"));
    const reposConfigPath = path.join(tmpDir, "repos.json");
    remoteNodesPath = path.join(tmpDir, "remote-nodes.json");
    const scipDir = path.join(tmpDir, "scip");
    const graphsDir = path.join(tmpDir, "graphs");
    const initialRepos: RepoConfig[] = [
      {
        id: "FWK/lpCanEngine",
        provider: "gitlab",
        defaultBranch: "develop_p35",
        trackedBranches: ["develop_p35"],
      },
    ];
    fs.writeFileSync(reposConfigPath, JSON.stringify({ repos: initialRepos }), "utf8");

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

    const registry = new RepoRegistry(config.reposDir, initialRepos);
    scipStore = new ScipIndexStore(scipDir);
    callGraphStore = new CallGraphStore(graphsDir);
    const remoteNodesStore = new RemoteNodesStore(remoteNodesPath, config.adminSessionSecret);
    const remoteScipRunner = new RemoteScipRunner(remoteNodesStore, scipStore, {
      transport: mockTransport,
    });
    const authService = new AuthService(
      [new StaticAuthProvider([{ token: "dev-tok", userId: "dev", repos: ["*"] }])],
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
    callGraphStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("encrypts SSH secrets with AES-256-GCM and safely quotes shell arguments", () => {
    const enc = encryptNodeSecret("my-ssh-pass", "seed-xyz");
    expect(enc.startsWith("enc:v1:")).toBe(true);
    expect(enc).not.toContain("my-ssh-pass");
    expect(decryptNodeSecret(enc, "seed-xyz")).toBe("my-ssh-pass");

    expect(shellQuote("/tmp/it's $(rm -rf /);`id`")).toBe("'/tmp/it'\\''s $(rm -rf /);`id`'");
  });

  it("blocks Guest access, encrypts stored passwords, probes SSH node, runs SCIP job over SFTP, and lights up SCIP L2 Knowledge Graph", async () => {
    // 1. Guests are strictly blocked (401) from viewing or triggering remote build nodes
    const guestGet = await fetch(`${baseUrl}/admin/api/remote-nodes`);
    expect(guestGet.status).toBe(401);
    const guestRun = await fetch(`${baseUrl}/admin/api/scip-jobs/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bindingId: "any" }),
    });
    expect(guestRun.status).toBe(401);

    // 2. Admin logs in via Cookie session
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPassword!23" }),
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    // 3. Create remote QNX build node with password auth
    const createNodeRes = await fetch(`${baseUrl}/admin/api/remote-nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        name: "qnx-build-01",
        platform: "qnx",
        host: "10.0.0.88",
        port: 22,
        username: "dangfan",
        authType: "password",
        secret: "super-secret-ssh-pass",
        scipClangPath: "/opt/tools/scip-clang-x86_64-linux",
        defaultSysroot: "/opt/qnx800/target/qnx",
        defaultTarget: "aarch64-unknown-nto-8.0.0",
      }),
    });
    expect(createNodeRes.status).toBe(200);
    const createdNode = ((await createNodeRes.json()) as any).node;
    expect(createdNode.hasSecret).toBe(true);
    expect(createdNode.encryptedSecret).toBeUndefined();

    // Verify plaintext password NEVER touches disk
    const rawDisk = fs.readFileSync(remoteNodesPath, "utf8");
    expect(rawDisk).not.toContain("super-secret-ssh-pass");
    expect(rawDisk).toContain("enc:v1:");

    // Updating node without resending secret preserves encrypted password
    const editNodeRes = await fetch(`${baseUrl}/admin/api/remote-nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        id: createdNode.id,
        name: "qnx-build-01",
        platform: "qnx",
        host: "10.0.0.88",
        port: 22,
        username: "dangfan",
        authType: "password",
        scipClangPath: "/opt/tools/scip-clang-x86_64-linux",
        defaultSysroot: "/opt/qnx800/target/qnx",
      }),
    });
    expect(editNodeRes.status).toBe(200);
    expect(((await editNodeRes.json()) as any).node.hasSecret).toBe(true);

    // 4. Probe remote build node connectivity (verifies preserved password decrypted cleanly!)
    const probeRes = await fetch(`${baseUrl}/admin/api/remote-nodes/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ id: createdNode.id }),
    });
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as any;
    expect(probeJson.ok).toBe(true);
    expect(probeJson.scipClangFound).toBe(true);
    expect(probeJson.nodeVersion).toBe("v22.14.0");
    expect(probeJson.glibc).toContain("2.35");

    // 5. Bind FWK/lpCanEngine@develop_p35 (qnx) to qnx-build-01
    const bindRes = await fetch(`${baseUrl}/admin/api/scip-bindings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        repoId: "FWK/lpCanEngine",
        nodeId: createdNode.id,
        branch: "develop_p35",
        variant: "qnx",
        remoteProjectRoot: "/home/dangfan/work/lpCanEngine",
        remoteCompdbPath: "/home/dangfan/work/lpCanEngine/build/compile_commands.json",
        jobs: 8,
      }),
    });
    expect(bindRes.status).toBe(200);
    const binding = ((await bindRes.json()) as any).binding;

    // 6. Trigger one-click remote SCIP L2 job -> SFTP pushes script, runs scip-clang, pulls .scip, imports SQLite!
    const runRes = await fetch(`${baseUrl}/admin/api/scip-jobs/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ bindingId: binding.id }),
    });
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as any;
    expect(runJson.ok).toBe(true);
    expect(runJson.job.state).toBe("completed");
    expect(runJson.job.commitSha).toBe("af611ad");
    expect(runJson.job.symbolCount).toBe(2);
    expect(runJson.job.occurrenceCount).toBe(3);
    expect(uploadedPaths.some((p) => p.endsWith("/qnx-scip-index.mjs"))).toBe(true);
    expect(executedCommands.some((c) => c.includes("qnx-scip-index.mjs") && c.includes("--jobs 8"))).toBe(true);
    expect(executedCommands.some((c) => c.startsWith("rm -f "))).toBe(true);

    // 7. Knowledge Graph immediately lights up with compiler-exact SCIP L2 (qnx) data!
    const graphRes = await fetch(
      `${baseUrl}/admin/api/graph?repo=FWK/lpCanEngine&branch=develop_p35`
    );
    expect(graphRes.status).toBe(200);
    const graphJson = (await graphRes.json()) as any;
    expect(graphJson.indexed).toBe(true);
    expect(graphJson.source).toBe("scip");
    expect(graphJson.variant).toBe("qnx");
    expect(graphJson.nodes.map((n: any) => n.label).sort()).toEqual(["onFrame", "tx"]);
    expect(graphJson.edges).toHaveLength(1);
  });
});
