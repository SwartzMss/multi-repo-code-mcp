import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import tls from "node:tls";
import type { EmailSettingsStore, SmtpSecurityMode } from "../storage/emailSettingsStore.js";
import type { RefreshJobProgress, RemoteScipJob } from "../types.js";

export interface SmtpSendConfig {
  host: string;
  port: number;
  security: SmtpSecurityMode;
  from: string;
  to: string[];
  auth?: { user: string; pass: string };
  timeoutMs?: number;
}

export interface EmailSendResult {
  ok: boolean;
  skipped?: boolean;
  recipients?: string[];
  error?: string;
}

export interface EmailDeliveryStatus {
  at: string;
  ok: boolean;
  subject: string;
  recipients: string[];
  error?: string;
}

/**
 * Extracts raw `user@domain` envelope address from `"Display Name" <user@domain>` or bare email.
 */
export function extractEnvelopeEmail(raw: string): string {
  const trimmed = raw.trim().replace(/[\r\n]/g, "");
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(trimmed);
  return (angle ? angle[1] : trimmed).trim();
}

export function parseRecipients(raw: string): string[] {
  return raw
    .split(/[,;，；\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.includes("@"));
}

function encodeMimeWordUtf8(text: string): string {
  const clean = text.replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function formatFromHeader(rawFrom: string): string {
  const trimmed = rawFrom.trim().replace(/[\r\n]+/g, "");
  const match = /^(.*?)<([^<>\s]+@[^<>\s]+)>$/.exec(trimmed);
  if (!match) return trimmed;
  const display = match[1].trim().replace(/^"|"$/g, "");
  const addr = match[2].trim();
  if (!display) return `<${addr}>`;
  if (/^[\x20-\x7E]*$/.test(display)) return `"${display.replace(/"/g, '\\"')}" <${addr}>`;
  return `${encodeMimeWordUtf8(display)} <${addr}>`;
}

function dotStuff(data: string): string {
  return data.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
}

function buildMimeMessage(opts: {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
}): string {
  const msgId = `<${crypto.randomBytes(12).toString("hex")}@${os.hostname().replace(/[^a-zA-Z0-9.-]/g, "") || "localhost"}>`;
  const headers = [
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${msgId}`,
    `From: ${formatFromHeader(opts.from)}`,
    `To: ${opts.to.join(", ")}`,
    `Subject: ${encodeMimeWordUtf8(opts.subject)}`,
    "MIME-Version: 1.0",
  ];

  if (!opts.html) {
    return [
      ...headers,
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(opts.text, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd(),
    ].join("\r\n");
  }

  const boundary = `cmcp_${crypto.randomBytes(10).toString("hex")}`;
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(opts.text, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd(),
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(opts.html, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd(),
    `--${boundary}--`,
  ].join("\r\n");
}

class SmtpLineReader {
  private buf = "";
  private waiters: Array<{ resolve: (res: { code: number; lines: string[] }) => void; reject: (err: Error) => void }> = [];
  private queued: Array<{ code: number; lines: string[] }> = [];
  private pendingLines: string[] = [];
  private closedErr?: Error;

  attach(sock: net.Socket): void {
    sock.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      while (true) {
        const idx = this.buf.indexOf("\n");
        if (idx < 0) break;
        const line = this.buf.slice(0, idx).replace(/\r$/, "");
        this.buf = this.buf.slice(idx + 1);
        this.pendingLines.push(line);
        const m = /^(\d{3})([ -])/.exec(line);
        if (m && m[2] === " ") {
          const resp = { code: Number(m[1]), lines: this.pendingLines };
          this.pendingLines = [];
          const waiter = this.waiters.shift();
          if (waiter) waiter.resolve(resp);
          else this.queued.push(resp);
        }
      }
    });
    sock.on("error", (err) => this.fail(err));
    sock.on("close", () => this.fail(new Error("SMTP connection closed unexpectedly")));
  }

  private fail(err: Error): void {
    if (this.closedErr) return;
    this.closedErr = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  nextResponse(): Promise<{ code: number; lines: string[] }> {
    if (this.queued.length > 0) return Promise.resolve(this.queued.shift()!);
    if (this.closedErr) return Promise.reject(this.closedErr);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

/**
 * Zero-dependency RFC 5321 SMTP client supporting:
 * - Intranet unauthenticated relay (port 25, security="none")
 * - STARTTLS (port 587, security="starttls")
 * - Implicit TLS/SSL (port 465, security="ssl")
 * - Optional AUTH PLAIN / AUTH LOGIN
 * - Self-signed intranet certificates (`rejectUnauthorized: false`)
 */
export async function sendSmtpMail(
  cfg: SmtpSendConfig,
  message: { subject: string; text: string; html?: string }
): Promise<void> {
  const timeoutMs = cfg.timeoutMs ?? 15_000;
  const host = cfg.host.trim();
  if (!host) throw new Error("未配置 SMTP 主机地址");
  const fromEnvelope = extractEnvelopeEmail(cfg.from);
  if (!fromEnvelope || !fromEnvelope.includes("@")) {
    throw new Error("发件人邮箱格式无效");
  }
  const rcpts = cfg.to.map(extractEnvelopeEmail).filter((e) => e.includes("@"));
  if (rcpts.length === 0) throw new Error("未配置有效收件人邮箱");

  const ehloHost = os.hostname().replace(/[^a-zA-Z0-9.-]/g, "") || "localhost";
  let sock: net.Socket;
  let reader = new SmtpLineReader();

  const connectPlain = () =>
    new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host, port: cfg.port });
      s.setTimeout(timeoutMs, () => s.destroy(new Error(`SMTP 连接超时 (${host}:${cfg.port})`)));
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });

  const connectSsl = () =>
    new Promise<net.Socket>((resolve, reject) => {
      const s = tls.connect({
        host,
        port: cfg.port,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: false,
      });
      s.setTimeout(timeoutMs, () => s.destroy(new Error(`SMTPS 连接超时 (${host}:${cfg.port})`)));
      s.once("secureConnect", () => resolve(s));
      s.once("error", reject);
    });

  sock = cfg.security === "ssl" ? await connectSsl() : await connectPlain();
  reader.attach(sock);

  const sendCmd = async (cmd: string, expectCodes: number[]): Promise<{ code: number; lines: string[] }> => {
    sock.write(`${cmd}\r\n`, "utf8");
    const resp = await reader.nextResponse();
    if (!expectCodes.includes(resp.code)) {
      throw new Error(`SMTP 错误 (${resp.code}): ${resp.lines.join(" | ")}`);
    }
    return resp;
  };

  try {
    // 1. Server greeting
    const greet = await reader.nextResponse();
    if (greet.code !== 220) {
      throw new Error(`SMTP 握手失败 (${greet.code}): ${greet.lines.join(" | ")}`);
    }

    // 2. EHLO (fallback HELO)
    let ehloLines: string[] = [];
    try {
      const ehlo = await sendCmd(`EHLO ${ehloHost}`, [250]);
      ehloLines = ehlo.lines;
    } catch {
      await sendCmd(`HELO ${ehloHost}`, [250]);
    }

    // 3. Optional STARTTLS upgrade (strictly skipped when security === "none"!)
    if (cfg.security === "starttls") {
      await sendCmd("STARTTLS", [220]);
      sock.removeAllListeners("data");
      sock.removeAllListeners("error");
      sock.removeAllListeners("close");
      const tlsSock = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const upgraded = tls.connect({
          socket: sock,
          servername: net.isIP(host) ? undefined : host,
          rejectUnauthorized: false,
        });
        upgraded.setTimeout(timeoutMs, () => upgraded.destroy(new Error("SMTP STARTTLS 超时")));
        upgraded.once("secureConnect", () => resolve(upgraded));
        upgraded.once("error", reject);
      });
      sock = tlsSock;
      reader = new SmtpLineReader();
      reader.attach(sock);
      const ehlo2 = await sendCmd(`EHLO ${ehloHost}`, [250]);
      ehloLines = ehlo2.lines;
    }

    // 4. Optional SMTP authentication
    if (cfg.auth?.user && cfg.auth.pass) {
      const authCaps = ehloLines.join(" ").toUpperCase();
      if (authCaps.includes("PLAIN")) {
        const token = Buffer.from(`\0${cfg.auth.user}\0${cfg.auth.pass}`, "utf8").toString("base64");
        await sendCmd(`AUTH PLAIN ${token}`, [235]);
      } else {
        await sendCmd("AUTH LOGIN", [334]);
        await sendCmd(Buffer.from(cfg.auth.user, "utf8").toString("base64"), [334]);
        await sendCmd(Buffer.from(cfg.auth.pass, "utf8").toString("base64"), [235]);
      }
    }

    // 5. Envelope + DATA
    await sendCmd(`MAIL FROM:<${fromEnvelope}>`, [250]);
    for (const rcpt of rcpts) {
      await sendCmd(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await sendCmd("DATA", [354]);

    const mime = buildMimeMessage({
      from: cfg.from,
      to: rcpts,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
    sock.write(`${dotStuff(mime)}\r\n.\r\n`, "utf8");
    const dataResp = await reader.nextResponse();
    if (dataResp.code !== 250) {
      throw new Error(`SMTP 投递被拒绝 (${dataResp.code}): ${dataResp.lines.join(" | ")}`);
    }

    // 6. Polite QUIT
    await sendCmd("QUIT", [221, 250]).catch(() => {});
  } finally {
    try {
      sock.end();
      sock.destroy();
    } catch {
      // ignore cleanup errors
    }
  }
}

function escapeHtml(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c)
  );
}

/**
 * High-level email notification service wired to RemoteScipRunner and RefreshManager failures.
 */
export class EmailNotificationService {
  private readonly store: EmailSettingsStore;
  private readonly cooldownMs: number;
  private readonly lastAlertAt = new Map<string, number>();
  private lastDelivery?: EmailDeliveryStatus;

  constructor(store: EmailSettingsStore, options: { cooldownMs?: number } = {}) {
    this.store = store;
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 30 * 60_000);
  }

  getLastDelivery(): EmailDeliveryStatus | undefined {
    return this.lastDelivery ? { ...this.lastDelivery } : undefined;
  }

  /**
   * Clears failure cooldown for a given alert key (called when a previously failing job succeeds).
   */
  clearAlertCooldown(key: string): void {
    this.lastAlertAt.delete(key);
  }

  private isInCooldown(key: string, now = Date.now()): boolean {
    if (this.cooldownMs <= 0) return false;
    const prev = this.lastAlertAt.get(key);
    return prev !== undefined && now - prev < this.cooldownMs;
  }

  private markAlertSent(key: string, now = Date.now()): void {
    this.lastAlertAt.set(key, now);
    if (this.lastAlertAt.size > 500) {
      const cutoff = now - this.cooldownMs;
      for (const [k, ts] of this.lastAlertAt.entries()) {
        if (ts <= cutoff) this.lastAlertAt.delete(k);
      }
    }
  }

  async sendEmail(
    subject: string,
    text: string,
    html?: string,
    options: { ignoreEnabledFlag?: boolean } = {}
  ): Promise<EmailSendResult> {
    const cfg = this.store.getInternalWithSecrets();
    if (!options.ignoreEnabledFlag && !cfg.enabled) {
      return { ok: false, skipped: true, error: "邮件通知未启用" };
    }
    const recipients = parseRecipients(cfg.to);
    if (!cfg.smtpHost || !cfg.from || recipients.length === 0) {
      const msg = "邮件配置不完整（请填写 SMTP 主机、发件人与收件人）";
      console.warn(`[EMAIL] skipped: ${msg}`);
      return { ok: false, skipped: true, error: msg };
    }

    const prefix = (cfg.subjectPrefix || "[Code MCP]").trim();
    const fullSubject = prefix ? `${prefix} ${subject}` : subject;

    try {
      await sendSmtpMail(
        {
          host: cfg.smtpHost,
          port: cfg.smtpPort,
          security: cfg.security,
          from: cfg.from,
          to: recipients,
          auth:
            cfg.authEnabled && cfg.authUser && cfg.authPass
              ? { user: cfg.authUser, pass: cfg.authPass }
              : undefined,
        },
        { subject: fullSubject, text, html }
      );
      this.lastDelivery = {
        at: new Date().toISOString(),
        ok: true,
        subject: fullSubject,
        recipients,
      };
      console.log(`[EMAIL] sent "${fullSubject}" -> ${recipients.join(", ")}`);
      return { ok: true, recipients };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.lastDelivery = {
        at: new Date().toISOString(),
        ok: false,
        subject: fullSubject,
        recipients,
        error: errMsg,
      };
      console.error(`[EMAIL] failed "${fullSubject}": ${errMsg}`);
      return { ok: false, recipients, error: errMsg };
    }
  }

  async sendTestEmail(): Promise<EmailSendResult> {
    const nowStr = new Date().toLocaleString();
    const text = `这是一封来自 Code MCP 服务台的测试邮件。\n发送时间：${nowStr}\n如果您收到此邮件，说明 SMTP 告警通道配置正常。`;
    const html =
      `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:600px;color:#111827;">` +
      `<h3 style="margin:0 0 10px;color:#2563EB;">Code MCP 邮件通知测试</h3>` +
      `<p style="margin:0 0 8px;">这是一封来自 <b>Code MCP 服务台</b> 的测试邮件。</p>` +
      `<p style="margin:0;color:#6B7280;font-size:13px;">发送时间：${escapeHtml(nowStr)}</p>` +
      `</div>`;
    return this.sendEmail("邮件通知配置测试", text, html, { ignoreEnabledFlag: true });
  }

  async notifyScipJobFailure(job: RemoteScipJob): Promise<EmailSendResult> {
    const cooldownKey = `scip:${job.repoId}:${job.branch}:${job.variant}`;
    const failedMods = (job.moduleResults ?? []).filter((m) => m.state === "failed");
    const isPartialFullFail = job.state === "completed" && failedMods.length > 0;
    if (job.state !== "failed" && !isPartialFullFail) {
      this.clearAlertCooldown(cooldownKey);
      return { ok: false, skipped: true };
    }

    const cfg = this.store.getPublic();
    if (!cfg.enabled || !cfg.notifyOnScipFail) {
      return { ok: false, skipped: true };
    }
    if (this.isInCooldown(cooldownKey)) {
      console.log(`[EMAIL] cooldown suppressed SCIP alert for ${cooldownKey}`);
      return { ok: false, skipped: true, error: "告警冷却期内已合并" };
    }

    const title = isPartialFullFail
      ? `全量构建部分失败：${job.repoId} (${failedMods.length}/${job.moduleResults?.length ?? 0} 个模块失败)`
      : `SCIP 构建失败：${job.repoId} [${job.variant}]`;

    const tailLogs = (job.logs ?? []).slice(-20);
    const missingHeaders = (job.missingHeaders ?? []).slice(0, 10);

    const textLines = [
      `任务状态: ${isPartialFullFail ? "部分模块失败" : "失败"}`,
      `目标仓库/构建组: ${job.repoId}`,
      `分支: ${job.branch}`,
      `目标平台: ${job.variant}`,
      `远端编译机: ${job.nodeName}`,
      `触发方式: ${job.trigger === "scheduled" ? "定时触发" : "手动触发"}`,
      `时间: ${job.finishedAt || new Date().toISOString()}`,
      job.error ? `失败原因: ${job.error}` : "",
      failedMods.length > 0
        ? `\n失败模块 (${failedMods.length}):\n` +
          failedMods.map((m) => `- ${m.repoId}@${m.branch}: ${m.error || "未知错误"}`).join("\n")
        : "",
      missingHeaders.length > 0
        ? `\n缺失头文件 Top ${missingHeaders.length}:\n` +
          missingHeaders.map((h) => `- ${h.header} (${h.count} 次)`).join("\n")
        : "",
      tailLogs.length > 0 ? `\n最近日志:\n${tailLogs.join("\n")}` : "",
    ].filter(Boolean);

    const html =
      `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:720px;color:#111827;line-height:1.6;">` +
      `<h3 style="margin:0 0 12px;color:#DC2626;">${escapeHtml(title)}</h3>` +
      `<table style="border-collapse:collapse;width:100%;font-size:13px;margin-bottom:14px;">` +
        `<tr><td style="padding:6px 10px;border:1px solid #E5E7EB;background:#F9FAFB;width:120px;">目标</td><td style="padding:6px 10px;border:1px solid #E5E7EB;"><code>${escapeHtml(job.repoId)}</code> (${escapeHtml(job.branch)})</td></tr>` +
        `<tr><td style="padding:6px 10px;border:1px solid #E5E7EB;background:#F9FAFB;">平台 / 编译机</td><td style="padding:6px 10px;border:1px solid #E5E7EB;"><code>${escapeHtml(job.variant)}</code> · ${escapeHtml(job.nodeName)}</td></tr>` +
        `<tr><td style="padding:6px 10px;border:1px solid #E5E7EB;background:#F9FAFB;">触发 / 时间</td><td style="padding:6px 10px;border:1px solid #E5E7EB;">${job.trigger === "scheduled" ? "定时触发" : "手动触发"} · ${escapeHtml(job.finishedAt || new Date().toISOString())}</td></tr>` +
        (job.error ? `<tr><td style="padding:6px 10px;border:1px solid #E5E7EB;background:#FEF2F2;color:#B91C1C;">失败原因</td><td style="padding:6px 10px;border:1px solid #E5E7EB;color:#B91C1C;">${escapeHtml(job.error)}</td></tr>` : "") +
      `</table>` +
      (failedMods.length > 0
        ? `<h4 style="margin:12px 0 6px;">失败模块明细 (${failedMods.length})</h4><ul style="margin:0 0 12px;padding-left:20px;font-size:13px;">` +
          failedMods.map((m) => `<li><code>${escapeHtml(m.repoId)}@${escapeHtml(m.branch)}</code>: ${escapeHtml(m.error || "未知错误")}</li>`).join("") +
          `</ul>`
        : "") +
      (missingHeaders.length > 0
        ? `<h4 style="margin:12px 0 6px;">缺失头文件</h4><ul style="margin:0 0 12px;padding-left:20px;font-size:13px;">` +
          missingHeaders.map((h) => `<li><code>${escapeHtml(h.header)}</code>（${h.count} 次）</li>`).join("") +
          `</ul>`
        : "") +
      (tailLogs.length > 0
        ? `<h4 style="margin:12px 0 6px;">末尾日志</h4><pre style="background:#111827;color:#E5E7EB;padding:12px;border-radius:6px;font-size:12px;overflow:auto;white-space:pre-wrap;">${escapeHtml(tailLogs.join("\n"))}</pre>`
        : "") +
      `</div>`;

    const res = await this.sendEmail(title, textLines.join("\n"), html);
    if (res.ok) this.markAlertSent(cooldownKey);
    return res;
  }

  async notifyRefreshJobFailure(job: RefreshJobProgress): Promise<EmailSendResult> {
    const cooldownKey = `sync:${job.repoId}`;
    if (job.state !== "failed") {
      this.clearAlertCooldown(cooldownKey);
      return { ok: false, skipped: true };
    }
    const cfg = this.store.getPublic();
    if (!cfg.enabled || !cfg.notifyOnSyncFail) {
      return { ok: false, skipped: true };
    }
    if (this.isInCooldown(cooldownKey)) {
      console.log(`[EMAIL] cooldown suppressed sync alert for ${cooldownKey}`);
      return { ok: false, skipped: true, error: "告警冷却期内已合并" };
    }

    const title = `仓库同步/刷新失败：${job.repoId}`;
    const tailLogs = (job.logs ?? []).slice(-15);
    const text = [
      `仓库: ${job.repoId}`,
      `触发方式: ${job.trigger}`,
      `时间: ${job.finishedAt || new Date().toISOString()}`,
      `失败原因: ${job.error || "未知错误"}`,
      tailLogs.length > 0 ? `\n最近日志:\n${tailLogs.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const html =
      `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:680px;color:#111827;line-height:1.6;">` +
      `<h3 style="margin:0 0 12px;color:#DC2626;">${escapeHtml(title)}</h3>` +
      `<p style="margin:0 0 8px;"><b>失败原因：</b><span style="color:#B91C1C;">${escapeHtml(job.error || "未知错误")}</span></p>` +
      `<p style="margin:0 0 12px;font-size:13px;color:#6B7280;">触发方式：${escapeHtml(job.trigger)} · 时间：${escapeHtml(job.finishedAt || new Date().toISOString())}</p>` +
      (tailLogs.length > 0
        ? `<pre style="background:#111827;color:#E5E7EB;padding:12px;border-radius:6px;font-size:12px;overflow:auto;white-space:pre-wrap;">${escapeHtml(tailLogs.join("\n"))}</pre>`
        : "") +
      `</div>`;

    const res = await this.sendEmail(title, text, html);
    if (res.ok) this.markAlertSent(cooldownKey);
    return res;
  }
}
