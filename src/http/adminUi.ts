import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolves the static Web Service Portal directory (`public/`) reliably whether
 * executed from TypeScript source (`src/http/adminUi.ts`) or compiled output (`dist/http/adminUi.js`).
 */
export function resolvePortalPublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..", "public");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return path.resolve(process.cwd(), "public");
}

/**
 * Reads `public/index.html` fresh from disk so frontend edits take effect
 * on browser refresh without recompiling TypeScript.
 */
export function renderAdminUiHtml(_requiresAdminToken = false): string {
  const htmlPath = path.join(resolvePortalPublicDir(), "index.html");
  return fs.readFileSync(htmlPath, "utf8");
}
