import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client as Ssh2Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { RemoteBuildNode } from "../types.js";

/**
 * POSIX-safe single-quote escaping preventing shell injection on remote Linux hosts.
 */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface RemoteExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RemoteExecOptions {
  /** Abort remote command if it runs longer than this many milliseconds (default: no per-call limit unless set) */
  timeoutMs?: number;
  /** Maximum retained tail characters for stdout/stderr buffers to prevent OOM on huge builds (default: 512 KB) */
  maxOutputChars?: number;
}

export interface RemoteSshSession {
  exec(
    command: string,
    onLine?: (line: string, stream: "stdout" | "stderr") => void,
    options?: RemoteExecOptions
  ): Promise<RemoteExecResult>;
  uploadBuffer(remotePath: string, data: Buffer): Promise<void>;
  uploadFile?(remotePath: string, localPath: string): Promise<void>;
  downloadBuffer(remotePath: string): Promise<Buffer>;
  close(): void;
}

export interface RemoteSshTransport {
  connect(
    node: RemoteBuildNode,
    creds: { secret?: string; passphrase?: string }
  ): Promise<RemoteSshSession>;
}

function expandHomeDir(p: string): string {
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/**
 * Production SSH2 + SFTP transport (works identically on Windows and Linux hosts, zero native addons).
 */
export class Ssh2Transport implements RemoteSshTransport {
  async connect(
    node: RemoteBuildNode,
    creds: { secret?: string; passphrase?: string }
  ): Promise<RemoteSshSession> {
    const connCfg: ConnectConfig = {
      host: node.host,
      port: node.port || 22,
      username: node.username,
      readyTimeout: 15_000,
      keepaliveInterval: 15_000,
    };

    if (node.authType === "password") {
      if (!creds.secret) {
        throw new Error(`远端节点 ${node.name} 未配置 SSH 登录密码`);
      }
      connCfg.password = creds.secret;
    } else {
      if (creds.secret && creds.secret.includes("BEGIN ")) {
        connCfg.privateKey = creds.secret;
      } else {
        const keyPath = expandHomeDir(
          node.privateKeyPath || path.join(os.homedir(), ".ssh", "id_rsa")
        );
        if (!fs.existsSync(keyPath)) {
          throw new Error(`找不到 SSH 私钥文件: ${keyPath}`);
        }
        connCfg.privateKey = fs.readFileSync(keyPath);
      }
      if (creds.passphrase) {
        connCfg.passphrase = creds.passphrase;
      }
    }

    const client = new Ssh2Client();
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        client.removeAllListeners();
        reject(err);
      };
      client.once("ready", () => {
        client.removeListener("error", onError);
        resolve();
      });
      client.once("error", onError);
      client.connect(connCfg);
    });

    let cachedSftp: SFTPWrapper | null = null;
    const getSftp = (): Promise<SFTPWrapper> => {
      if (cachedSftp) return Promise.resolve(cachedSftp);
      return new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((err, sftp) => {
          if (err) reject(err);
          else {
            cachedSftp = sftp;
            resolve(sftp);
          }
        });
      });
    };

    return {
      exec(command, onLine, options) {
        const maxOutputChars = options?.maxOutputChars ?? 512 * 1024;
        const timeoutMs = options?.timeoutMs ?? 0;

        const appendCapped = (prev: string, chunk: string): string => {
          const next = prev + chunk;
          if (next.length <= maxOutputChars) return next;
          return next.slice(next.length - maxOutputChars);
        };

        return new Promise<RemoteExecResult>((resolve, reject) => {
          let settled = false;
          let timer: NodeJS.Timeout | undefined;
          const finishResolve = (res: RemoteExecResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(res);
          };
          const finishReject = (err: Error) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            reject(err);
          };

          client.exec(command, (err, stream) => {
            if (err) {
              finishReject(err);
              return;
            }
            let stdout = "";
            let stderr = "";
            let outBuf = "";
            let errBuf = "";

            if (timeoutMs > 0) {
              timer = setTimeout(() => {
                try {
                  stream.signal?.("KILL");
                  stream.close();
                } catch {
                  // ignore close errors on timeout
                }
                finishReject(new Error(`远端命令执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
              }, timeoutMs);
              timer.unref?.();
            }

            const flushLines = (chunk: string, isErr: boolean) => {
              if (isErr) {
                stderr = appendCapped(stderr, chunk);
                errBuf += chunk;
                const lines = errBuf.split(/\r?\n/);
                errBuf = lines.pop() ?? "";
                for (const l of lines) if (l.trim()) onLine?.(l, "stderr");
              } else {
                stdout = appendCapped(stdout, chunk);
                outBuf += chunk;
                const lines = outBuf.split(/\r?\n/);
                outBuf = lines.pop() ?? "";
                for (const l of lines) if (l.trim()) onLine?.(l, "stdout");
              }
            };

            stream.on("data", (d: Buffer) => flushLines(d.toString("utf8"), false));
            stream.stderr.on("data", (d: Buffer) => flushLines(d.toString("utf8"), true));
            stream.on("close", (code: number | null) => {
              if (outBuf.trim()) onLine?.(outBuf, "stdout");
              if (errBuf.trim()) onLine?.(errBuf, "stderr");
              finishResolve({ code: code ?? 0, stdout, stderr });
            });
            stream.on("error", finishReject);
          });
        });
      },

      async uploadBuffer(remotePath: string, data: Buffer): Promise<void> {
        const sftp = await getSftp();
        await new Promise<void>((resolve, reject) => {
          const ws = sftp.createWriteStream(remotePath, { mode: 0o755 });
          ws.once("close", () => resolve());
          ws.once("error", reject);
          ws.end(data);
        });
      },

      async uploadFile(remotePath: string, localPath: string): Promise<void> {
        const sftp = await getSftp();
        await new Promise<void>((resolve, reject) => {
          const rs = fs.createReadStream(localPath);
          const ws = sftp.createWriteStream(remotePath, { mode: 0o755 });
          rs.once("error", reject);
          ws.once("error", reject);
          ws.once("close", () => resolve());
          rs.pipe(ws);
        });
      },

      async downloadBuffer(remotePath: string): Promise<Buffer> {
        const sftp = await getSftp();
        return new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const rs = sftp.createReadStream(remotePath);
          rs.on("data", (c: Buffer) => chunks.push(c));
          rs.once("end", () => resolve(Buffer.concat(chunks)));
          rs.once("error", reject);
        });
      },

      close() {
        try {
          client.end();
        } catch {
          // ignore
        }
      },
    };
  }
}
