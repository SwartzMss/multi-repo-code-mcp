import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isSensitivePath } from "../code/fsGuard.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { RemoteNodesStore } from "../remote/remoteNodesStore.js";
import {
  shellQuote,
  Ssh2Transport,
  type RemoteSshSession,
  type RemoteSshTransport,
} from "../remote/sshTransport.js";
import type { AiSettingsStore } from "../storage/aiSettingsStore.js";
import type { PlatformsStore } from "../storage/platformsStore.js";
import type { RemoteScipJob } from "../types.js";

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: ChatToolCall[];
    };
    finish_reason?: string;
  }>;
  error?: { message?: string };
}

export interface AgentToolTraceItem {
  tool: string;
  args: Record<string, unknown>;
  preview: string;
}

export interface DiscoverBuildConfigInput {
  mode: "module" | "full";
  nodeId: string;
  repoId?: string;
  groupName?: string;
  hintDir?: string;
  variant?: string;
}

export interface DiscoverBuildProposal {
  projectRoot?: string;
  workspaceRoot?: string;
  syncCommand?: string;
  buildCommand?: string;
  compdbPath?: string;
  confidence: "high" | "medium" | "low";
  summary: string;
  evidence: string[];
}

export interface DiscoverBuildConfigResult {
  ok: boolean;
  proposal?: DiscoverBuildProposal;
  stepsUsed: number;
  toolTrace: AgentToolTraceItem[];
  durationMs: number;
  error?: string;
}

export interface DiagnoseJobResult {
  ok: boolean;
  diagnosis?: {
    category: string;
    rootCause: string;
    suggestedFixes: string[];
    suggestedCommand?: string;
    summary: string;
  };
  durationMs: number;
  error?: string;
}

export interface AiTestConnectionResult {
  ok: boolean;
  model: string;
  latencyMs: number;
  reply?: string;
  error?: string;
}

const DiscoverProposalSchema = z.object({
  projectRoot: z.string().max(500).optional(),
  workspaceRoot: z.string().max(500).optional(),
  syncCommand: z.string().max(1000).optional(),
  buildCommand: z.string().max(2000).optional(),
  compdbPath: z.string().max(500).optional(),
  confidence: z.enum(["high", "medium", "low"]).default("medium"),
  summary: z.string().default(""),
  evidence: z.array(z.string()).default([]),
});

const DiagnosisSchema = z.object({
  category: z.string().default("构建/环境异常"),
  rootCause: z.string().default(""),
  suggestedFixes: z.array(z.string()).default([]),
  suggestedCommand: z.string().optional(),
  summary: z.string().default(""),
});

const SAFE_PATTERN_RE = /^[A-Za-z0-9._*?/-]{1,80}$/;

function assertSafeRemotePath(raw: string): string {
  const clean = raw.trim();
  if (!clean || clean.length > 500 || clean.includes("\0") || /[\r\n]/.test(clean)) {
    throw new Error(`非法的远端路径: ${raw}`);
  }
  return clean;
}

function resolveChatEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

/**
 * Strips `<think>...</think>` blocks emitted by reasoning models and extracts a JSON object.
 */
export function extractJsonObjectFromLlmText(rawText: string): unknown {
  const stripped = rawText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(stripped);
  const candidate = (fenced ? fenced[1] : stripped).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("模型未返回合法 JSON 格式");
  }
}

const READONLY_AGENT_TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "list_dir",
      description:
        "Read-only: list directory entries on the remote Linux build node (up to depth 2, max 120 entries).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute POSIX path on the remote build machine" },
          maxDepth: { type: "number", description: "1 or 2 (default 1)" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "find_files",
      description:
        "Read-only: search files by filename pattern on the remote Linux build node (e.g. 'compile_commands.json', 'CMakeLists.txt', 'build*.sh', 'deps.dot').",
      parameters: {
        type: "object",
        properties: {
          root: { type: "string", description: "Absolute POSIX root directory on the remote build machine" },
          namePattern: { type: "string", description: "Filename glob pattern, e.g. '*build*.sh' or 'CMakeLists.txt'" },
        },
        required: ["root", "namePattern"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_file_head",
      description:
        "Read-only: read the first N lines (max 120) of a non-sensitive text file on the remote build machine (e.g. build.sh, CMakeLists.txt, Makefile, README.md).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute POSIX file path on the remote build machine" },
          maxLines: { type: "number", description: "Lines to read (1..120, default 80)" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "inspect_local_repo",
      description:
        "Read-only: inspect top-level files and build scripts of an already-synced repository on the local MCP server without SSH round-trips.",
      parameters: {
        type: "object",
        properties: {
          repoId: { type: "string", description: "Canonical repository ID" },
        },
        required: ["repoId"],
      },
    },
  },
];

/**
 * Zero-dependency OpenAI-compatible AI Assistant (supports intranet vLLM, Ollama, or cloud gateways).
 * Strictly read-only: NEVER executes write/build/delete shell commands on remote build nodes;
 * only inspects directory layout & build scripts to propose editable form configs or diagnose failures.
 */
export class AiAgentService {
  private readonly store: AiSettingsStore;
  private readonly remoteNodesStore?: RemoteNodesStore;
  private readonly registry?: RepoRegistry;
  private readonly platformsStore?: PlatformsStore;
  private readonly transport: RemoteSshTransport;

  constructor(
    store: AiSettingsStore,
    options: {
      remoteNodesStore?: RemoteNodesStore;
      registry?: RepoRegistry;
      platformsStore?: PlatformsStore;
      transport?: RemoteSshTransport;
    } = {}
  ) {
    this.store = store;
    this.remoteNodesStore = options.remoteNodesStore;
    this.registry = options.registry;
    this.platformsStore = options.platformsStore;
    this.transport = options.transport ?? new Ssh2Transport();
  }

  private async callChatCompletions(
    messages: ChatMessage[],
    options: {
      tools?: typeof READONLY_AGENT_TOOLS;
      maxTokens?: number;
      timeoutMs?: number;
      ignoreEnabledFlag?: boolean;
    } = {}
  ): Promise<NonNullable<ChatCompletionResponse["choices"]>[number]["message"]> {
    const cfg = this.store.getInternalWithSecrets();
    if (!options.ignoreEnabledFlag && !cfg.enabled) {
      throw new Error("AI 助手尚未启用，请先在「AI 助手」页面开启并保存配置");
    }
    if (!cfg.baseUrl || !cfg.model) {
      throw new Error("AI 模型配置不完整（请填写 OpenAI 兼容接口地址与模型名称）");
    }

    const endpoint = resolveChatEndpoint(cfg.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.apiKey) {
      headers.Authorization = `Bearer ${cfg.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      temperature: 0.1,
    };
    if (options.maxTokens) body.max_tokens = options.maxTokens;
    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools;
      body.tool_choice = "auto";
    }

    const timeoutMs = options.timeoutMs ?? cfg.timeoutMs ?? 45_000;
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text();
    let parsed: ChatCompletionResponse;
    try {
      parsed = JSON.parse(text) as ChatCompletionResponse;
    } catch {
      throw new Error(`模型接口返回非 JSON 响应 (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      const errMsg = parsed.error?.message || text.slice(0, 240);
      throw new Error(`模型接口调用失败 (HTTP ${res.status}): ${errMsg}`);
    }

    const msg = parsed.choices?.[0]?.message;
    if (!msg) {
      throw new Error("模型未返回有效回复内容");
    }
    return msg;
  }

  async testConnection(): Promise<AiTestConnectionResult> {
    const cfg = this.store.getPublic();
    const started = Date.now();
    try {
      const msg = await this.callChatCompletions(
        [{ role: "user", content: "Reply with OK only." }],
        { maxTokens: 16, timeoutMs: 20_000, ignoreEnabledFlag: true }
      );
      return {
        ok: true,
        model: cfg.model,
        latencyMs: Date.now() - started,
        reply: (msg?.content ?? "OK").trim().slice(0, 80),
      };
    } catch (err) {
      return {
        ok: false,
        model: cfg.model,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async executeReadOnlyTool(
    session: RemoteSshSession | undefined,
    name: string,
    rawArgs: Record<string, unknown>
  ): Promise<string> {
    if (name === "inspect_local_repo") {
      const repoId = typeof rawArgs.repoId === "string" ? rawArgs.repoId.trim() : "";
      if (!repoId || !this.registry) return "Error: repository registry unavailable or missing repoId";
      const meta = await this.registry.getMetadataAsync(repoId);
      if (!meta || !meta.exists) return `Repository "${repoId}" is not synced locally yet.`;
      const entries = fs.readdirSync(meta.absPath, { withFileTypes: true }).slice(0, 80);
      const listing = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n");
      const snippets: string[] = [];
      for (const fname of ["CMakeLists.txt", "build.sh", "Makefile", "README.md"]) {
        const fpath = path.join(meta.absPath, fname);
        if (fs.existsSync(fpath) && fs.statSync(fpath).isFile() && !isSensitivePath(fname)) {
          const head = fs.readFileSync(fpath, "utf8").split(/\r?\n/).slice(0, 60).join("\n");
          snippets.push(`--- ${fname} ---\n${head}`);
        }
      }
      return `Local repo ${repoId} top-level:\n${listing}\n\n${snippets.join("\n\n")}`.slice(0, 6000);
    }

    if (!session) {
      return "Error: SSH session is not connected.";
    }

    if (name === "list_dir") {
      const dir = assertSafeRemotePath(String(rawArgs.path ?? ""));
      const depth = Math.max(1, Math.min(2, Math.floor(Number(rawArgs.maxDepth) || 1)));
      const res = await session.exec(
        `if [ -d ${shellQuote(dir)} ]; then find ${shellQuote(dir)} -maxdepth ${depth} -mindepth 1 2>/dev/null | head -n 120; else echo "DIR_NOT_FOUND: ${dir}"; fi`,
        undefined,
        { timeoutMs: 12_000, maxOutputChars: 16_000 }
      );
      return (res.stdout || res.stderr || "(empty)").slice(0, 6000);
    }

    if (name === "find_files") {
      const root = assertSafeRemotePath(String(rawArgs.root ?? ""));
      const pat = String(rawArgs.namePattern ?? "").trim();
      if (!SAFE_PATTERN_RE.test(pat)) {
        return "Error: invalid namePattern (only alphanumeric, '.', '_', '*', '?', '/', '-' allowed)";
      }
      const res = await session.exec(
        `if [ -d ${shellQuote(root)} ]; then find ${shellQuote(root)} -maxdepth 4 -name ${shellQuote(pat)} -type f 2>/dev/null | head -n 60; else echo "DIR_NOT_FOUND: ${root}"; fi`,
        undefined,
        { timeoutMs: 15_000, maxOutputChars: 16_000 }
      );
      return (res.stdout || "(no matching files)").slice(0, 6000);
    }

    if (name === "read_file_head") {
      const fpath = assertSafeRemotePath(String(rawArgs.path ?? ""));
      const base = path.posix.basename(fpath);
      if (isSensitivePath(fpath) || isSensitivePath(base)) {
        return "Error: reading sensitive file (.env, key, secret, credential, token) is strictly blocked by security policy.";
      }
      const maxLines = Math.max(1, Math.min(120, Math.floor(Number(rawArgs.maxLines) || 80)));
      const res = await session.exec(
        `if [ -f ${shellQuote(fpath)} ]; then head -n ${maxLines} ${shellQuote(fpath)} 2>/dev/null; else echo "FILE_NOT_FOUND: ${fpath}"; fi`,
        undefined,
        { timeoutMs: 12_000, maxOutputChars: 16_000 }
      );
      return (res.stdout || res.stderr || "(empty)").slice(0, 6000);
    }

    return `Error: unknown read-only tool "${name}"`;
  }

  /**
   * Read-only Discovery Agent: inspects remote build machine directories and build scripts
   * (maxSteps capped) and outputs a structured configuration proposal for administrator confirmation.
   */
  async discoverBuildConfig(input: DiscoverBuildConfigInput): Promise<DiscoverBuildConfigResult> {
    const started = Date.now();
    const cfg = this.store.getInternalWithSecrets();
    const maxSteps = cfg.maxSteps || 6;
    const totalDeadline = started + (cfg.timeoutMs || 45_000);
    const toolTrace: AgentToolTraceItem[] = [];

    if (!cfg.enabled) {
      return {
        ok: false,
        stepsUsed: 0,
        toolTrace,
        durationMs: Date.now() - started,
        error: "AI 助手尚未启用，请先在左侧「AI 助手」页面完成配置并开启",
      };
    }

    const node = this.remoteNodesStore?.getNodeInternal(input.nodeId);
    if (!node) {
      return {
        ok: false,
        stepsUsed: 0,
        toolTrace,
        durationMs: Date.now() - started,
        error: `远端编译机不存在: ${input.nodeId}`,
      };
    }

    let session: RemoteSshSession | undefined;
    try {
      const creds = this.remoteNodesStore!.decryptNodeCredentials(node);
      session = await this.transport.connect(node, creds);

      // Expand ~ via remote $HOME
      let resolvedWorkDir = (node.workDir || "~/code-mcp-workspace").trim();
      if (resolvedWorkDir === "~" || resolvedWorkDir.startsWith("~/")) {
        const homeRes = await session.exec(`printf '%s' "$HOME"`, undefined, { timeoutMs: 10_000 });
        const home = homeRes.stdout.trim() || "/tmp";
        resolvedWorkDir =
          resolvedWorkDir === "~" ? home : `${home.replace(/\/+$/, "")}/${resolvedWorkDir.slice(2)}`;
      }

      const defaultRoot =
        input.mode === "module" && input.repoId
          ? `${resolvedWorkDir.replace(/\/+$/, "")}/modules/${input.repoId}`
          : `${resolvedWorkDir.replace(/\/+$/, "")}/full/${input.groupName || "workspace"}`;
      const startHint = input.hintDir?.trim() || defaultRoot;
      const plat = input.variant ? this.platformsStore?.getByAlias(input.variant) : undefined;

      const systemPrompt =
        `你是 Code MCP 平台的只读构建探测助手。你的职责是通过只读工具检查远端 Linux 编译机与本地仓库结构，` +
        `推断出最合理的构建目录、构建命令与 compile_commands.json 路径，供管理员确认后保存。\n` +
        `规则：\n` +
        `1. 只能使用提供的只读工具，最多探索 ${maxSteps} 步，尽早得出结论。\n` +
        `2. 如果目录中有 build.sh / CMakeLists.txt / Makefile，读前几十行即可确认构建方式（如 CMake 建议带 -DCMAKE_EXPORT_COMPILE_COMMANDS=ON）。\n` +
        `3. 严禁虚构不存在的路径；如果某个字段无法确定请留空字符串 ""。\n` +
        `4. 最终必须仅返回一个合法 JSON 对象（不要多余 Markdown 解释），格式为：\n` +
        (input.mode === "module"
          ? `{"projectRoot":"远端模块目录(如使用默认托管目录可留空)","buildCommand":"模块构建命令","compdbPath":"可选compile_commands.json路径(留空自动查找)","confidence":"high|medium|low","summary":"一句话中文说明","evidence":["依据1","依据2"]}`
          : `{"workspaceRoot":"远端全量源码目录(如使用默认托管目录可留空)","syncCommand":"可选同步命令","buildCommand":"全量构建命令","confidence":"high|medium|low","summary":"一句话中文说明","evidence":["依据1","依据2"]}`);

      const userPrompt = [
        `探测模式: ${input.mode === "module" ? "单模块编译" : "全量源码构建组"}`,
        input.repoId ? `目标仓库: ${input.repoId}` : "",
        input.groupName ? `构建组名: ${input.groupName}` : "",
        input.variant ? `目标平台: ${plat ? `${plat.name} (alias=${plat.alias})` : input.variant}` : "",
        `远端编译机: ${node.name} (${node.host})`,
        `编译机默认工作区: ${resolvedWorkDir}`,
        `建议起始探测路径: ${startHint}`,
        `请先探索路径与构建脚本，然后直接输出最终 JSON 配置建议。`,
      ]
        .filter(Boolean)
        .join("\n");

      const messages: ChatMessage[] = [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ];

      let stepsUsed = 0;
      let finalContent = "";

      for (let step = 0; step < maxSteps; step++) {
        const remainingMs = totalDeadline - Date.now();
        if (remainingMs <= 2_000) {
          throw new Error("AI 探测超时，请缩小起始目录或调大超时时间");
        }
        const isLastStep = step === maxSteps - 1;
        const msg = await this.callChatCompletions(messages, {
          tools: isLastStep ? undefined : READONLY_AGENT_TOOLS,
          maxTokens: 900,
          timeoutMs: Math.min(remainingMs, 30_000),
        });
        stepsUsed += 1;

        const toolCalls = msg?.tool_calls ?? [];
        if (toolCalls.length === 0 || isLastStep) {
          finalContent = (msg?.content ?? "").trim();
          break;
        }

        messages.push({
          role: "assistant",
          content: msg?.content ?? null,
          tool_calls: toolCalls,
        });

        for (const tc of toolCalls) {
          let argsObj: Record<string, unknown> = {};
          try {
            argsObj = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
          } catch {
            argsObj = {};
          }
          const output = await this.executeReadOnlyTool(session, tc.function.name, argsObj);
          toolTrace.push({
            tool: tc.function.name,
            args: argsObj,
            preview: output.slice(0, 220),
          });
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: output,
          });
        }
      }

      if (!finalContent) {
        throw new Error("AI 探测未能生成最终配置建议");
      }

      const rawJson = extractJsonObjectFromLlmText(finalContent);
      const parsed = DiscoverProposalSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new Error(`模型输出字段校验失败: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }

      return {
        ok: true,
        proposal: parsed.data,
        stepsUsed,
        toolTrace,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        stepsUsed: toolTrace.length,
        toolTrace,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      session?.close();
    }
  }

  /**
   * Analyzes a failed or partially-failed remote SCIP job and returns a structured Chinese root-cause diagnosis.
   */
  async diagnoseScipJob(job: RemoteScipJob): Promise<DiagnoseJobResult> {
    const started = Date.now();
    try {
      const failedMods = (job.moduleResults ?? []).filter((m) => m.state === "failed").slice(0, 15);
      const failedFiles = (job.failedFiles ?? []).slice(0, 15);
      const missingHeaders = (job.missingHeaders ?? []).slice(0, 15);
      const tailLogs = (job.logs ?? []).slice(-35);

      const prompt = [
        `请分析以下远程 C++/CMake/SCIP 构建任务失败原因，并严格输出一个 JSON 对象：`,
        `{"category":"问题分类(如 缺失头文件/交叉编译环境/Git鉴权/构建脚本错误/SCIP索引异常)","rootCause":"具体根因说明","suggestedFixes":["可执行修复步骤1","可执行修复步骤2"],"suggestedCommand":"可选：建议修改后的构建命令（无需改动可省略）","summary":"一句话总结"}`,
        "",
        `目标仓库/构建组: ${job.repoId}`,
        `分支: ${job.branch} | 平台: ${job.variant} | 编译机: ${job.nodeName}`,
        `状态: ${job.state}`,
        job.error ? `报错信息: ${job.error}` : "",
        failedMods.length > 0
          ? `失败模块:\n${failedMods.map((m) => `- ${m.repoId}@${m.branch}: ${m.error || "unknown"}`).join("\n")}`
          : "",
        missingHeaders.length > 0
          ? `缺失头文件 Top:\n${missingHeaders.map((h) => `- ${h.header} (${h.count}次)`).join("\n")}`
          : "",
        failedFiles.length > 0
          ? `失败文件 Top:\n${failedFiles.map((f) => `- ${f.file}:${f.line ?? ""} ${f.reason}`).join("\n")}`
          : "",
        tailLogs.length > 0 ? `末尾日志:\n${tailLogs.join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const msg = await this.callChatCompletions(
        [
          {
            role: "system",
            content:
              "你是资深 C++/QNX/Android/CMake 与 SCIP 构建排障专家。只输出合法 JSON，用简洁清晰的中文给出根因和可执行修复方案。",
          },
          { role: "user", content: prompt },
        ],
        { maxTokens: 900 }
      );

      const rawJson = extractJsonObjectFromLlmText(msg?.content ?? "");
      const parsed = DiagnosisSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new Error(`诊断结果解析失败: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }

      return {
        ok: true,
        diagnosis: parsed.data,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
