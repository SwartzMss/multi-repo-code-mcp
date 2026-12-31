import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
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
import { EmailNotificationService } from "../src/notify/emailService.js";
import { StaticAuthProvider } from "../src/providers/staticProvider.js";
import {
  decryptNodeSecret,
  encryptNodeSecret,
  RemoteNodesStore,
} from "../src/remote/remoteNodesStore.js";
import {
  parseScipDiagnostics,
  pickBestCompdbCandidate,
  RemoteScipRunner,
  shellQuote,
  type RemoteSshSession,
  type RemoteSshTransport,
} from "../src/remote/remoteScipRunner.js";
import { LocalSearchBackend } from "../src/search/localBackend.js";
import { SearchService } from "../src/search/searchService.js";
import { ZoektSearchBackend } from "../src/search/zoektBackend.js";
import { EmailSettingsStore } from "../src/storage/emailSettingsStore.js";
import { GitCredentialsStore } from "../src/storage/gitCredentialsStore.js";
import { PlatformsStore } from "../src/storage/platformsStore.js";
import { SystemSettingsStore } from "../src/storage/systemSettingsStore.js";
import { RefreshManager } from "../src/sync/refreshManager.js";
import type { RepoConfig } from "../src/types.js";

describe("Remote Linux Build Nodes & One-Click SSH/SFTP SCIP L2 Runner", () => {
  let tmpDir: string;
  let baseUrl: string;
  let serverHandle: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let scipStore: ScipIndexStore;
  let callGraphStore: CallGraphStore;
  let remoteScipRunner: RemoteScipRunner;
  let refreshManager: RefreshManager;
  let systemSettingsPath: string;
  let remoteNodesPath: string;
  let gitCredentialsPath: string;
  let emailSettingsPath: string;
  let gitCredentialsStore: GitCredentialsStore;
  let platformsStore: PlatformsStore;
  let emailSettingsStore: EmailSettingsStore;
  let emailService: EmailNotificationService;
  let toolsBinDir: string;
  const executedCommands: string[] = [];
  const uploadedPaths: string[] = [];
  const downloadedPaths: string[] = [];
  const importedEvents: Array<{ repoId: string; branch: string; variant: string; commitSha: string }> = [];

  const sampleCompdbPayload = Buffer.from(
    JSON.stringify([
      {
        directory: "/home/dangfan/work/lpCanEngine/build",
        file: "../src/can_engine.cpp",
        command: "ntoaarch64-g++ -Vgcc_ntoaarch64le -I../include -c ../src/can_engine.cpp -o can_engine.o",
      },
      {
        directory: "/home/dangfan/work/lpCanEngine/build",
        file: "../src/qnx_driver.cpp",
        command: "ntoaarch64-g++ -Vgcc_ntoaarch64le -I../include -c ../src/qnx_driver.cpp -o qnx_driver.o",
      },
    ]),
    "utf8"
  );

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
          if (command.includes('printf \'%s\' "$HOME"')) {
            return { code: 0, stdout: "/home/dangfan", stderr: "" };
          }
          if (command.includes("uname -srm")) {
            return {
              code: 0,
              stdout: [
                "OS:Linux 5.15.0 x86_64",
                "GLIBC:ldd (Ubuntu GLIBC 2.35-0ubuntu3) 2.35",
                "WORKDIR:OK",
                "SCIP:OK",
                "SYSROOT:OK",
              ].join("\n"),
              stderr: "",
            };
          }
          if (command.includes("GIT_MISSING")) {
            return { code: 0, stdout: "GIT_OK\n", stderr: "" };
          }
          if (command.includes("compile_commands.json") && command.includes("find ")) {
            if (command.includes("lpPHM")) {
              return { code: 0, stdout: "/home/dangfan/code-mcp-workspace/full/p35-qnx-full/lpPHM/build/compile_commands.json", stderr: "" };
            }
            return { code: 0, stdout: "/home/dangfan/code-mcp-workspace/modules/FWK/lpCanEngine/build/compile_commands.json", stderr: "" };
          }
          if (command.includes("-type d -name")) {
            if (command.includes("lpPHM")) {
              return { code: 0, stdout: "/home/dangfan/code-mcp-workspace/full/p35-qnx-full/lpPHM", stderr: "" };
            }
            return { code: 0, stdout: "/home/dangfan/code-mcp-workspace/full/p35-qnx-full/lpCanEngine", stderr: "" };
          }
          if (command.includes("SCIP_READY")) {
            return { code: 0, stdout: "SCIP_READY\n", stderr: "" };
          }
          if (command.includes("tar -xzf")) {
            return {
              code: 0,
              stdout: "ENTRY:/tmp/code-mcp-scip/tools/scip-clang-0.4.3-linux-x86_64-glibc2.31/run-scip-clang\n",
              stderr: "",
            };
          }
          if (command.includes("rev-parse --short HEAD")) {
            return { code: 0, stdout: "af611ad\n", stderr: "" };
          }
          if (command.includes("-E -x") && command.includes("-v /dev/null")) {
            return {
              code: 0,
              stdout: "",
              stderr: "#include <...> search starts here:\n /opt/qnx800/target/qnx/usr/include/c++/v1\n /opt/qnx800/target/qnx/usr/include\nEnd of search list.\n",
            };
          }
          if (command.includes("-dM -E -x")) {
            return {
              code: 0,
              stdout: "#define __QNX__ 1\n#define _NTO_VERSION 800\n",
              stderr: "",
            };
          }
          if (command.includes("--compdb-path=")) {
            onLine?.("src/can/parser.cpp:14:10: fatal error: 'calBase.h' file not found", "stderr");
            onLine?.("src/can/legacy.cpp:88:5: error: use of undeclared identifier 'foo'", "stderr");
            onLine?.("scip-clang indexed successfully", "stdout");
            return { code: 0, stdout: "done\n", stderr: "" };
          }
          if (command.includes("--version")) {
            return { code: 0, stdout: "scip-clang 0.3.3\n", stderr: "" };
          }
          if (command.includes("if [ -s")) {
            return { code: 0, stdout: "EXISTS\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
        async uploadBuffer(remotePath, data) {
          expect(data.length).toBeGreaterThan(0);
          uploadedPaths.push(remotePath);
        },
        async uploadFile(remotePath, localPath) {
          expect(fs.existsSync(localPath)).toBe(true);
          uploadedPaths.push(remotePath);
        },
        async downloadBuffer(remotePath) {
          downloadedPaths.push(remotePath);
          if (remotePath.endsWith(".json")) {
            return sampleCompdbPayload;
          }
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
    gitCredentialsPath = path.join(tmpDir, "git-credentials.json");
    emailSettingsPath = path.join(tmpDir, "email-settings.json");
    systemSettingsPath = path.join(tmpDir, "system-settings.json");
    const scipDir = path.join(tmpDir, "scip");
    const graphsDir = path.join(tmpDir, "graphs");
    toolsBinDir = path.join(tmpDir, "tools", "bin");
    fs.mkdirSync(toolsBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(toolsBinDir, "scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz"),
      Buffer.alloc(8192, 0x1f)
    );
    fs.writeFileSync(path.join(toolsBinDir, "scip-clang-v0.3.3-x86_64-linux"), Buffer.alloc(4096, 0x7f));
    const initialRepos: RepoConfig[] = [
      {
        id: "FWK/lpCanEngine",
        provider: "gitlab",
        remoteUrl: "http://gitlab.local/FWK/lpCanEngine.git",
        defaultBranch: "develop_p35",
        trackedBranches: ["develop_p35"],
      },
      {
        id: "FWK/lpPHM",
        provider: "gitlab",
        remoteUrl: "http://gitlab.local/FWK/lpPHM.git",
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
    const systemSettingsStore = new SystemSettingsStore(systemSettingsPath, config);
    refreshManager = new RefreshManager(registry, callGraphStore, config);
    refreshManager.applySchedule(systemSettingsStore.get());
    const remoteNodesStore = new RemoteNodesStore(remoteNodesPath, config.adminSessionSecret);
    gitCredentialsStore = new GitCredentialsStore(gitCredentialsPath, config.adminSessionSecret);
    platformsStore = new PlatformsStore(path.join(tmpDir, "platforms.json"));
    emailSettingsStore = new EmailSettingsStore(emailSettingsPath, config.adminSessionSecret);
    emailService = new EmailNotificationService(emailSettingsStore);
    remoteScipRunner = new RemoteScipRunner(remoteNodesStore, scipStore, {
      transport: mockTransport,
      toolsBinDir,
      getRepoConfig: (repoId) => registry.getConfig(repoId),
      gitCredentialsStore,
      platformsStore,
      onScipImported: (ev) => importedEvents.push(ev),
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
      refreshManager,
      remoteNodesStore,
      remoteScipRunner,
      gitCredentialsStore,
      platformsStore,
      emailSettingsStore,
      emailService,
      systemSettingsStore,
    });

    await new Promise<void>((resolve) => {
      serverHandle = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(serverHandle.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    remoteScipRunner.stop();
    refreshManager.stop();
    await new Promise<void>((resolve) => serverHandle.close(() => resolve()));
    scipStore.close();
    callGraphStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("encrypts SSH secrets with AES-256-GCM, safely quotes shell arguments, and parses Clang diagnostics", () => {
    const enc = encryptNodeSecret("my-ssh-pass", "seed-xyz");
    expect(enc.startsWith("enc:v1:")).toBe(true);
    expect(enc).not.toContain("my-ssh-pass");
    expect(decryptNodeSecret(enc, "seed-xyz")).toBe("my-ssh-pass");

    expect(shellQuote("/tmp/it's $(rm -rf /);`id`")).toBe("'/tmp/it'\\''s $(rm -rf /);`id`'");

    const diag = parseScipDiagnostics([
      "[12:00:01] 处理条数: 120/120 | 识别交叉编译平台: qnx",
      "[12:00:02] [stderr] src/a.cpp:10:10: fatal error: 'calBase.h' file not found",
      "[12:00:02] [stderr] src/b.cpp:20:10: fatal error: 'calBase.h' file not found",
      "[12:00:03] [stderr] src/a.cpp:42:3: error: unknown type name 'Foo'",
    ]);
    expect(diag.totalCompileEntries).toBe(120);
    expect(diag.failedFiles).toHaveLength(2);
    expect(diag.failedFiles[0]).toMatchObject({ file: "src/a.cpp", count: 2 });
    expect(diag.missingHeaders).toHaveLength(1);
    expect(diag.missingHeaders[0]).toMatchObject({ header: "calBase.h", count: 2 });

    // Smart compdb ranking: ignores third_party/tests noise even if newer, and matches variant + out-of-tree module
    expect(
      pickBestCompdbCandidate(
        [
          { path: "/ws/mod/tests/compile_commands.json", mtime: 9999 },
          { path: "/ws/mod/third_party/foo/compile_commands.json", mtime: 9998 },
          { path: "/ws/mod/build_android/compile_commands.json", mtime: 5000 },
          { path: "/ws/mod/build_qnx/compile_commands.json", mtime: 4000 },
        ],
        { variant: "qnx", preferDir: "/ws/mod" }
      )
    ).toBe("/ws/mod/build_qnx/compile_commands.json");

    expect(
      pickBestCompdbCandidate(
        [
          { path: "/ws/full/out/qnx/lpPHM/compile_commands.json", mtime: 6000 },
          { path: "/ws/full/out/qnx/lpCanEngine/compile_commands.json", mtime: 5000 },
        ],
        { variant: "qnx", moduleName: "lpCanEngine" }
      )
    ).toBe("/ws/full/out/qnx/lpCanEngine/compile_commands.json");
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
    expect(probeJson.workDirWritable).toBe(true);
    expect(probeJson.resolvedWorkDir).toBe("/home/dangfan/code-mcp-workspace");
    expect(probeJson.glibc).toContain("2.35");

    // 5. Bind FWK/lpCanEngine@develop_p35 (qnx) WITHOUT manual paths -> uses built-in <workDir>/modules/<repoId> + auto-find compdb!
    const bindRes = await fetch(`${baseUrl}/admin/api/scip-bindings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        repoId: "FWK/lpCanEngine",
        nodeId: createdNode.id,
        branch: "develop_p35",
        variant: "qnx",
        jobs: 8,
        scheduleTime: "03:00",
        remoteBuildCommand: "./build_qnx.sh",
      }),
    });
    expect(bindRes.status).toBe(200);
    const binding = ((await bindRes.json()) as any).binding;
    expect(binding.scheduleTime).toBe("03:00");
    expect(binding.autoGitPull).toBe(true);
    expect(binding.remoteBuildCommand).toBe("./build_qnx.sh");

    // 6. Trigger one-click remote SCIP L2 job -> runs autoGitPull -> remoteBuildCommand -> scip-clang -> SFTP pull -> import!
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
    expect(runJson.job.totalCompileEntries).toBe(2);
    expect(runJson.job.failedFiles).toHaveLength(2);
    expect(runJson.job.missingHeaders).toHaveLength(1);
    expect(runJson.job.missingHeaders[0].header).toBe("calBase.h");
    expect(executedCommands.some((c) => c.includes("git -C") && c.includes("fetch --prune origin"))).toBe(true);
    expect(executedCommands.some((c) => c.includes("/home/dangfan/code-mcp-workspace/modules/FWK/lpCanEngine") && c.includes("./build_qnx.sh"))).toBe(true);
    expect(importedEvents.some((e) => e.repoId === "FWK/lpCanEngine" && e.variant === "qnx")).toBe(true);
    // Zero remote Node.js dependency: compdb rewritten locally and uploaded as .clang.json; pure scip-clang invoked directly!
    expect(uploadedPaths.some((p) => p.endsWith("/qnx-scip-index.mjs"))).toBe(false);
    expect(uploadedPaths.some((p) => p.endsWith(".clang.json"))).toBe(true);
    expect(downloadedPaths.some((p) => p.endsWith("/compile_commands.json"))).toBe(true);
    expect(executedCommands.some((c) => c.includes("--compdb-path=") && c.includes("--jobs=8"))).toBe(true);
    expect(executedCommands.some((c) => c.startsWith("rm -f "))).toBe(true);

    // 6d. System Scheduling & Build Strategy API + persistence + inline schedule patch + cache clear
    const guestSettings = await fetch(`${baseUrl}/admin/api/system-settings`);
    expect(guestSettings.status).toBe(401);
    const guestCacheClear = await fetch(`${baseUrl}/admin/api/cache/clear`, { method: "POST" });
    expect(guestCacheClear.status).toBe(401);

    const putSettingsRes = await fetch(`${baseUrl}/admin/api/system-settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        l1SyncMode: "daily",
        l1DailyTime: "02:30",
        gitFetchDepth: 20,
        scipAutoRefreshLocalRepo: true,
      }),
    });
    expect(putSettingsRes.status).toBe(200);
    const putSettingsJson = (await putSettingsRes.json()) as any;
    expect(putSettingsJson.settings.l1SyncMode).toBe("daily");
    expect(putSettingsJson.settings.l1DailyTime).toBe("02:30");
    expect(putSettingsJson.settings.gitFetchDepth).toBe(20);
    expect(putSettingsJson.schedule.mode).toBe("daily");

    // Verify daily L1 sync triggers exactly once at 02:30
    expect(refreshManager.runDueDailySync(new Date(2026, 11, 30, 2, 29))).toBe(false);
    expect(refreshManager.runDueDailySync(new Date(2026, 11, 30, 2, 30))).toBe(true);
    expect(refreshManager.runDueDailySync(new Date(2026, 11, 30, 2, 30))).toBe(false);

    // Reopen SystemSettingsStore from disk to verify persistence across restarts
    const reloadedSettings = new SystemSettingsStore(systemSettingsPath, {
      refreshIntervalMinutes: 0,
      gitFetchDepth: 1,
    }).get();
    expect(reloadedSettings.l1SyncMode).toBe("daily");
    expect(reloadedSettings.l1DailyTime).toBe("02:30");
    expect(reloadedSettings.gitFetchDepth).toBe(20);

    // Inline schedule patch updates binding cleanly
    const patchSchedRes = await fetch(`${baseUrl}/admin/api/scip-bindings/schedule`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ bindingId: binding.id, scheduleTime: "04:15" }),
    });
    expect(patchSchedRes.status).toBe(200);
    expect(((await patchSchedRes.json()) as any).binding.scheduleTime).toBe("04:15");

    // Admin cache clear succeeds cleanly
    const clearCacheRes = await fetch(`${baseUrl}/admin/api/cache/clear`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ target: "auth" }),
    });
    expect(clearCacheRes.status).toBe(200);
    expect(((await clearCacheRes.json()) as any).cleared).toBe("auth");

    // 6b. Daily scheduler triggers at the patched local HH:MM (04:15) once per calendar day (no duplicate runs)
    const notDue = remoteScipRunner.runDueScheduledJobs(new Date(2026, 11, 30, 4, 14));
    expect(notDue).toEqual([]);
    const dueFirst = remoteScipRunner.runDueScheduledJobs(new Date(2026, 11, 30, 4, 15));
    expect(dueFirst).toEqual([binding.id]);
    const dueSecondSameDay = remoteScipRunner.runDueScheduledJobs(new Date(2026, 11, 30, 4, 15));
    expect(dueSecondSameDay).toEqual([]);

    // 6c. One-click SFTP binary deploy lists local tools/bin, deploys atomically, and blocks Guest & path traversal
    const guestBins = await fetch(`${baseUrl}/admin/api/remote-nodes/local-binaries`);
    expect(guestBins.status).toBe(401);

    const binsRes = await fetch(`${baseUrl}/admin/api/remote-nodes/local-binaries`, {
      headers: { Cookie: cookiePair },
    });
    expect(binsRes.status).toBe(200);
    const binsJson = (await binsRes.json()) as any;
    // Repo-bundled .tar.gz directory package is prioritized first
    expect(binsJson.binaries[0].name).toBe("scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz");
    expect(binsJson.binaries[0].isBundle).toBe(true);
    expect(binsJson.binaries.map((b: any) => b.name)).toContain("scip-clang-v0.3.3-x86_64-linux");

    const badDeployRes = await fetch(`${baseUrl}/admin/api/remote-nodes/deploy-scip-clang`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ nodeId: createdNode.id, binaryName: "../repos.json" }),
    });
    expect(badDeployRes.status).toBe(400);

    // Deploying .tar.gz extracts full directory & resolves run-scip-clang entrypoint
    const deployTarRes = await fetch(`${baseUrl}/admin/api/remote-nodes/deploy-scip-clang`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        nodeId: createdNode.id,
        binaryName: "scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz",
      }),
    });
    expect(deployTarRes.status).toBe(200);
    const deployTarJson = (await deployTarRes.json()) as any;
    expect(deployTarJson.ok).toBe(true);
    expect(deployTarJson.isBundle).toBe(true);
    expect(deployTarJson.executableOk).toBe(true);
    expect(deployTarJson.remotePath).toBe(
      "/tmp/code-mcp-scip/tools/scip-clang-0.4.3-linux-x86_64-glibc2.31/run-scip-clang"
    );

    // Adding a brand-new server WITHOUT scipClangPath auto-deploys the bundled .tar.gz on first SCIP run!
    const freshNodeRes = await fetch(`${baseUrl}/admin/api/remote-nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        name: "fresh-ubuntu-20",
        platform: "qnx",
        host: "10.0.0.99",
        port: 22,
        username: "dev",
        authType: "password",
        secret: "super-secret-ssh-pass",
      }),
    });
    expect(freshNodeRes.status).toBe(200);
    const freshNode = ((await freshNodeRes.json()) as any).node;
    expect(freshNode.scipClangPath).toBe("");

    const freshBindRes = await fetch(`${baseUrl}/admin/api/scip-bindings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        repoId: "FWK/lpCanEngine",
        nodeId: freshNode.id,
        branch: "develop_p35",
        variant: "tbox",
        remoteBuildCommand: "./build_tbox.sh",
      }),
    });
    expect(freshBindRes.status).toBe(200);
    const freshBinding = ((await freshBindRes.json()) as any).binding;

    const autoDeployRunRes = await fetch(`${baseUrl}/admin/api/scip-jobs/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ bindingId: freshBinding.id }),
    });
    expect(autoDeployRunRes.status).toBe(200);
    const autoDeployJob = ((await autoDeployRunRes.json()) as any).job;
    expect(autoDeployJob.state).toBe("completed");
    expect(
      autoDeployJob.logs.some((l: string) =>
        l.includes("自动经 SFTP 分发内置包 (scip-clang-0.4.3-linux-x86_64-glibc2.31.tar.gz)")
      )
    ).toBe(true);

    // Node's scipClangPath is now automatically persisted to the extracted run-scip-clang entrypoint!
    const nodesAfterRes = await fetch(`${baseUrl}/admin/api/remote-nodes`, {
      headers: { Cookie: cookiePair },
    });
    const nodesAfter = ((await nodesAfterRes.json()) as any).nodes;
    const updatedFresh = nodesAfter.find((n: any) => n.id === freshNode.id);
    expect(updatedFresh.scipClangPath).toBe(
      "/tmp/code-mcp-scip/tools/scip-clang-0.4.3-linux-x86_64-glibc2.31/run-scip-clang"
    );

    const deployRes = await fetch(`${baseUrl}/admin/api/remote-nodes/deploy-scip-clang`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        nodeId: createdNode.id,
        binaryName: "scip-clang-v0.3.3-x86_64-linux",
        targetPath: "/opt/tools/scip-clang-compat",
      }),
    });
    expect(deployRes.status).toBe(200);
    const deployJson = (await deployRes.json()) as any;
    expect(deployJson.ok).toBe(true);
    expect(deployJson.executableOk).toBe(true);
    expect(deployJson.remotePath).toBe("/opt/tools/scip-clang-compat");
    expect(deployJson.versionOutput).toContain("0.3.3");
    expect(uploadedPaths.some((p) => p.startsWith("/opt/tools/scip-clang-compat.part."))).toBe(true);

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

    // 8. Full-Source Build Group WITHOUT manual paths: uses built-in <workDir>/full/<groupId> + auto-discovers module dirs & compdb!
    const guestFull = await fetch(`${baseUrl}/admin/api/full-builds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "unauth" }),
    });
    expect(guestFull.status).toBe(401);

    const createFullRes = await fetch(`${baseUrl}/admin/api/full-builds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        name: "p35-qnx-full",
        nodeId: createdNode.id,
        variant: "qnx",
        syncCommand: "repo sync -j4",
        buildCommand: "./build_all_qnx.sh",
        scheduleTime: "02:00",
        modules: [
          {
            repoId: "FWK/lpCanEngine",
            branch: "develop_p35",
          },
          {
            repoId: "FWK/lpPHM",
            branch: "develop_p35",
          },
        ],
      }),
    });
    expect(createFullRes.status).toBe(200);
    const fullGroup = ((await createFullRes.json()) as any).group;
    expect(fullGroup.modules).toHaveLength(2);

    const cmdCountBeforeFull = executedCommands.length;
    const runFullRes = await fetch(`${baseUrl}/admin/api/full-builds/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ groupId: fullGroup.id }),
    });
    expect(runFullRes.status).toBe(200);
    const fullJob = ((await runFullRes.json()) as any).job;
    expect(fullJob.kind).toBe("full_build");
    expect(fullJob.state).toBe("completed");
    expect(fullJob.moduleResults).toHaveLength(2);
    expect(fullJob.moduleResults.every((r: any) => r.state === "completed")).toBe(true);
    expect(scipStore.hasIndex("FWK/lpPHM", "develop_p35", "qnx")).toBe(true);

    const newFullCmds = executedCommands.slice(cmdCountBeforeFull);
    // Sync and full build commands executed EXACTLY ONCE inside built-in <workDir>/full/<groupId>!
    expect(newFullCmds.filter((c) => c.includes("repo sync -j4") && c.includes("/home/dangfan/code-mcp-workspace/full/"))).toHaveLength(1);
    expect(newFullCmds.filter((c) => c.includes("./build_all_qnx.sh") && c.includes("/home/dangfan/code-mcp-workspace/full/"))).toHaveLength(1);
    // Each module auto-discovered its compdb via SFTP and executed pure binary scip-clang directly!
    expect(downloadedPaths.some((p) => p.includes("lpPHM/build/compile_commands.json"))).toBe(true);
    expect(newFullCmds.filter((c) => c.includes("--compdb-path="))).toHaveLength(2);

    // 8b. skipBuild / onlyRepoId skips full build cmd and re-runs SCIP for just FWK/lpPHM
    const cmdCountBeforeSkip = executedCommands.length;
    const runOneRes = await fetch(`${baseUrl}/admin/api/full-builds/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ groupId: fullGroup.id, onlyRepoId: "FWK/lpPHM" }),
    });
    expect(runOneRes.status).toBe(200);
    const oneJob = ((await runOneRes.json()) as any).job;
    expect(oneJob.state).toBe("completed");
    expect(oneJob.moduleResults).toHaveLength(1);
    expect(oneJob.moduleResults[0].repoId).toBe("FWK/lpPHM");
    const skipCmds = executedCommands.slice(cmdCountBeforeSkip);
    expect(skipCmds.some((c) => c.includes("./build_all_qnx.sh"))).toBe(false);

    // 8c. Daily scheduler also triggers full-source build groups once per day
    expect(remoteScipRunner.runDueScheduledJobs(new Date(2026, 11, 30, 2, 0))).toEqual([
      `full:${fullGroup.id}`,
    ]);
    expect(remoteScipRunner.runDueScheduledJobs(new Date(2026, 11, 30, 2, 0))).toEqual([]);

    // 9. Multi-PAT Git Credential Pool: blocks guests, encrypts tokens at rest, and auto-prioritizes host & cached matches
    const guestCreds = await fetch(`${baseUrl}/admin/api/git-credentials`);
    expect(guestCreds.status).toBe(401);

    const addCred1 = await fetch(`${baseUrl}/admin/api/git-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        name: "team-a-pat",
        provider: "gitlab",
        token: "glpat-secret-team-a-1111",
      }),
    });
    expect(addCred1.status).toBe(200);
    const cred1 = ((await addCred1.json()) as any).credential;
    expect(cred1.tokenMask).toBe("glpa****1111");
    expect(cred1.encryptedToken).toBeUndefined();

    const addCred2 = await fetch(`${baseUrl}/admin/api/git-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        name: "team-b-pat",
        provider: "gitlab",
        host: "gitlab.corp.local",
        token: "glpat-secret-team-b-2222",
      }),
    });
    expect(addCred2.status).toBe(200);
    const cred2 = ((await addCred2.json()) as any).credential;

    // Plaintext tokens NEVER touch disk
    const credDisk = fs.readFileSync(gitCredentialsPath, "utf8");
    expect(credDisk).not.toContain("glpat-secret-team-a-1111");
    expect(credDisk).not.toContain("glpat-secret-team-b-2222");
    expect(credDisk).toContain("enc:v1:");

    // Candidate ordering: host-specific comes before wildcard, and cached repo match moves to #1!
    const beforeCache = gitCredentialsStore.getCandidatesForRepo({
      repoId: "FWK/lpCanEngine",
      provider: "gitlab",
      remoteUrl: "https://gitlab.corp.local/FWK/lpCanEngine.git",
    });
    expect(beforeCache[0].id).toBe(cred2.id);
    expect(beforeCache[1].id).toBe(cred1.id);

    gitCredentialsStore.recordRepoMatch("FWK/lpCanEngine", cred1.id);
    const afterCache = gitCredentialsStore.getCandidatesForRepo({
      repoId: "FWK/lpCanEngine",
      provider: "gitlab",
      remoteUrl: "https://gitlab.corp.local/FWK/lpCanEngine.git",
    });
    expect(afterCache[0].id).toBe(cred1.id);
    expect(afterCache[1].id).toBe(cred2.id);

    // System settings exposes gitCredentials with boundRepoCount = 1
    const sysRes = await fetch(`${baseUrl}/admin/api/system-settings`, {
      headers: { Cookie: cookiePair },
    });
    const sysJson = (await sysRes.json()) as any;
    const listedCred1 = sysJson.gitCredentials.find((c: any) => c.id === cred1.id);
    expect(listedCred1.boundRepoCount).toBe(1);

    // Deleting a credential succeeds and clears its repo bindings
    const delCred = await fetch(
      `${baseUrl}/admin/api/git-credentials?id=${encodeURIComponent(cred1.id)}`,
      { method: "DELETE", headers: { Cookie: cookiePair } }
    );
    expect(delCred.status).toBe(200);

    // 10. Platform / Chip management: starts empty, blocks guest writes, validates unique alias, injects PLATFORM_ALIAS/PLATFORM_NAME into remote builds
    const initPlatformsRes = await fetch(`${baseUrl}/api/platforms`);
    expect(initPlatformsRes.status).toBe(200);
    expect(((await initPlatformsRes.json()) as any).platforms).toEqual([]);

    const guestAddPlat = await fetch(`${baseUrl}/admin/api/platforms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "8797", alias: "xdc_8797" }),
    });
    expect(guestAddPlat.status).toBe(401);

    const addPlatRes = await fetch(`${baseUrl}/admin/api/platforms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        name: "8797 QNX",
        alias: "xdc_8797",
        moduleBuildCommand: "./build_mod.sh $PLATFORM_ALIAS",
        fullBuildCommand: "./build_full.sh $PLATFORM_ALIAS",
      }),
    });
    expect(addPlatRes.status).toBe(200);
    const plat = ((await addPlatRes.json()) as any).platform;
    expect(plat.name).toBe("8797 QNX");
    expect(plat.alias).toBe("xdc_8797");
    expect(plat.moduleBuildCommand).toBe("./build_mod.sh $PLATFORM_ALIAS");
    expect(plat.fullBuildCommand).toBe("./build_full.sh $PLATFORM_ALIAS");

    // Duplicate alias rejected
    const dupPlatRes = await fetch(`${baseUrl}/admin/api/platforms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ name: "Another 8797", alias: "XDC_8797" }),
    });
    expect(dupPlatRes.status).toBe(400);

    // Remote module build WITHOUT explicit remoteBuildCommand automatically inherits platform's moduleBuildCommand!
    const platBindRes = await fetch(`${baseUrl}/admin/api/scip-bindings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        repoId: "FWK/lpCanEngine",
        nodeId: createdNode.id,
        branch: "develop_p35",
        variant: plat.alias,
      }),
    });
    expect(platBindRes.status).toBe(200);
    const platBinding = ((await platBindRes.json()) as any).binding;
    const cmdBeforePlat = executedCommands.length;
    const platRunRes = await fetch(`${baseUrl}/admin/api/scip-jobs/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ bindingId: platBinding.id }),
    });
    expect(platRunRes.status).toBe(200);
    const platCmds = executedCommands.slice(cmdBeforePlat);
    expect(
      platCmds.some(
        (c) =>
          c.includes("PLATFORM_ALIAS='xdc_8797'") &&
          c.includes("PLATFORM_NAME='8797 QNX'") &&
          c.includes("./build_mod.sh $PLATFORM_ALIAS")
      )
    ).toBe(true);

    // Remote full-source build WITHOUT explicit buildCommand automatically inherits platform's fullBuildCommand!
    const platFullRes = await fetch(`${baseUrl}/admin/api/full-builds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        name: "8797-auto-full",
        nodeId: createdNode.id,
        variant: plat.alias,
        modules: [{ repoId: "FWK/lpCanEngine", branch: "develop_p35" }],
      }),
    });
    expect(platFullRes.status).toBe(200);
    const platFullGroup = ((await platFullRes.json()) as any).group;
    const cmdBeforeFullPlat = executedCommands.length;
    const platFullRunRes = await fetch(`${baseUrl}/admin/api/full-builds/run?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({ groupId: platFullGroup.id }),
    });
    expect(platFullRunRes.status).toBe(200);
    const platFullCmds = executedCommands.slice(cmdBeforeFullPlat);
    expect(
      platFullCmds.some(
        (c) =>
          c.includes("PLATFORM_ALIAS='xdc_8797'") &&
          c.includes("./build_full.sh $PLATFORM_ALIAS")
      )
    ).toBe(true);

    const delPlatRes = await fetch(
      `${baseUrl}/admin/api/platforms?id=${encodeURIComponent(plat.id)}`,
      { method: "DELETE", headers: { Cookie: cookiePair } }
    );
    expect(delPlatRes.status).toBe(200);

    // 11. Zero-dependency SMTP email notification: guest blocked, config saved & encrypted, test & failure alerts delivered to local mock SMTP relay
    const guestEmailRes = await fetch(`${baseUrl}/admin/api/email-config`);
    expect(guestEmailRes.status).toBe(401);

    const receivedMails: Array<{ from: string; rcpts: string[]; data: string }> = [];
    const mockSmtp = net.createServer((sock) => {
      let buf = "";
      let inData = false;
      let cur = { from: "", rcpts: [] as string[], data: "" };
      sock.write("220 mock-intranet-smtp ESMTP\r\n");
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (true) {
          if (inData) {
            const endIdx = buf.indexOf("\r\n.\r\n");
            if (endIdx < 0) break;
            cur.data = buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            inData = false;
            receivedMails.push(cur);
            cur = { from: "", rcpts: [], data: "" };
            sock.write("250 2.0.0 OK queued\r\n");
            continue;
          }
          const nl = buf.indexOf("\r\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          const upper = line.toUpperCase();
          if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
            sock.write("250-mock-intranet-smtp\r\n250 SIZE 10485760\r\n");
          } else if (upper.startsWith("MAIL FROM:")) {
            cur.from = line.slice(10).trim();
            sock.write("250 OK\r\n");
          } else if (upper.startsWith("RCPT TO:")) {
            cur.rcpts.push(line.slice(8).trim());
            sock.write("250 OK\r\n");
          } else if (upper === "DATA") {
            inData = true;
            sock.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (upper === "QUIT") {
            sock.write("221 Bye\r\n");
            sock.end();
          } else {
            sock.write("250 OK\r\n");
          }
        }
      });
    });

    await new Promise<void>((resolve) => mockSmtp.listen(0, "127.0.0.1", () => resolve()));
    const smtpPort = (mockSmtp.address() as AddressInfo).port;
    try {
      // Save optional auth password -> verify AES-256 encryption on disk and redacted API response
      const saveAuthRes = await fetch(`${baseUrl}/admin/api/email-config`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({
          enabled: true,
          smtpHost: "127.0.0.1",
          smtpPort,
          security: "none",
          from: '"Code MCP" <ci-notify@corp.local>',
          to: "dev-a@corp.local, dev-b@corp.local",
          subjectPrefix: "[Code MCP]",
          authEnabled: true,
          authUser: "ci-user",
          authPass: "super-secret-smtp-pass",
          notifyOnScipFail: true,
          notifyOnSyncFail: true,
        }),
      });
      expect(saveAuthRes.status).toBe(200);
      const savedAuth = ((await saveAuthRes.json()) as any).config;
      expect(savedAuth.hasAuth).toBe(true);
      expect(savedAuth.authPass).toBeUndefined();
      expect(savedAuth.encryptedAuthPass).toBeUndefined();
      const rawEmailDisk = fs.readFileSync(emailSettingsPath, "utf8");
      expect(rawEmailDisk).not.toContain("super-secret-smtp-pass");
      expect(rawEmailDisk).toContain("enc:v1:");

      // Switch to intranet port-25 unauthenticated relay mode and send test email
      const saveRelayRes = await fetch(`${baseUrl}/admin/api/email-config`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({
          enabled: true,
          smtpHost: "127.0.0.1",
          smtpPort,
          security: "none",
          from: '"Code MCP" <ci-notify@corp.local>',
          to: "dev-a@corp.local, dev-b@corp.local",
          subjectPrefix: "[Code MCP]",
          authEnabled: false,
          notifyOnScipFail: true,
          notifyOnSyncFail: true,
        }),
      });
      expect(saveRelayRes.status).toBe(200);
      expect(((await saveRelayRes.json()) as any).config.hasAuth).toBe(false);

      const testEmailRes = await fetch(`${baseUrl}/admin/api/email/test`, {
        method: "POST",
        headers: { Cookie: cookiePair },
      });
      expect(testEmailRes.status).toBe(200);
      const testEmailJson = (await testEmailRes.json()) as any;
      expect(testEmailJson.ok).toBe(true);
      expect(testEmailJson.recipients).toEqual(["dev-a@corp.local", "dev-b@corp.local"]);
      expect(receivedMails).toHaveLength(1);
      expect(receivedMails[0].from).toBe("<ci-notify@corp.local>");
      expect(receivedMails[0].rcpts).toEqual(["<dev-a@corp.local>", "<dev-b@corp.local>"]);

      // Trigger SCIP failure alert email (and verify missing header + error details are delivered)
      const failAlert = await emailService.notifyScipJobFailure({
        jobId: "job-fail-1",
        bindingId: "bind-1",
        nodeId: createdNode.id,
        nodeName: "qnx-build-01",
        repoId: "FWK/lpCanEngine",
        branch: "develop_p35",
        variant: "qnx",
        state: "failed",
        percent: 55,
        step: "remote_build",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        error: "远端构建命令失败 (exit=2)",
        missingHeaders: [{ header: "calBase.h", count: 3 }],
        logs: ["[stderr] fatal error: calBase.h not found"],
      });
      expect(failAlert.ok).toBe(true);
      expect(receivedMails).toHaveLength(2);
      const decodedAlert = Buffer.from(
        receivedMails[1].data.split("Content-Transfer-Encoding: base64\r\n\r\n")[1].split("\r\n--")[0].replace(/\r\n/g, ""),
        "base64"
      ).toString("utf8");
      expect(decodedAlert).toContain("FWK/lpCanEngine");
      expect(decodedAlert).toContain("calBase.h");
      expect(decodedAlert).toContain("远端构建命令失败 (exit=2)");

      // Anti-storm cooldown: repeated failure for the same repo/branch/variant is suppressed
      const dupAlert = await emailService.notifyScipJobFailure({
        jobId: "job-fail-2",
        bindingId: "bind-1",
        nodeId: createdNode.id,
        nodeName: "qnx-build-01",
        repoId: "FWK/lpCanEngine",
        branch: "develop_p35",
        variant: "qnx",
        state: "failed",
        percent: 55,
        step: "remote_build",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        error: "远端构建命令失败 (exit=2)",
        logs: [],
      });
      expect(dupAlert.skipped).toBe(true);
      expect(receivedMails).toHaveLength(2);

      // Recovery resets cooldown so a subsequent failure alerts immediately again
      await emailService.notifyScipJobFailure({
        jobId: "job-ok-1",
        bindingId: "bind-1",
        nodeId: createdNode.id,
        nodeName: "qnx-build-01",
        repoId: "FWK/lpCanEngine",
        branch: "develop_p35",
        variant: "qnx",
        state: "completed",
        percent: 100,
        step: "done",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        logs: [],
      });
      const alertAfterRecovery = await emailService.notifyScipJobFailure({
        jobId: "job-fail-3",
        bindingId: "bind-1",
        nodeId: createdNode.id,
        nodeName: "qnx-build-01",
        repoId: "FWK/lpCanEngine",
        branch: "develop_p35",
        variant: "qnx",
        state: "failed",
        percent: 55,
        step: "remote_build",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        error: "回归失败",
        logs: [],
      });
      expect(alertAfterRecovery.ok).toBe(true);
      expect(receivedMails).toHaveLength(3);

      // Cancel job endpoint enforces admin auth and returns 404 for non-active job
      const guestCancel = await fetch(`${baseUrl}/admin/api/scip-jobs/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: "non-existent" }),
      });
      expect(guestCancel.status).toBe(401);
      const adminCancelMissing = await fetch(`${baseUrl}/admin/api/scip-jobs/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ jobId: "non-existent" }),
      });
      expect(adminCancelMissing.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => mockSmtp.close(() => resolve()));
    }
  });
});
