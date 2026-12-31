import fs from "node:fs";
import path from "node:path";

/**
 * Reads and parses a JSON file if it exists; returns `undefined` when missing or malformed.
 */
export function readJsonFileSync<T>(filePath: string): T | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Atomically writes formatted JSON via a PID+timestamp temporary sibling file + rename.
 * Pass `{ mode: 0o600 }` for files containing encrypted credentials or secrets.
 */
export function writeJsonAtomicSync(
  filePath: string,
  data: unknown,
  options: { mode?: number } = {}
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  if (options.mode !== undefined) {
    fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: options.mode });
  } else {
    fs.writeFileSync(tmp, payload, "utf8");
  }
  fs.renameSync(tmp, filePath);
}
