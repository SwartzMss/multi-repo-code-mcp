import crypto from "node:crypto";

export const SECRET_BOX_PREFIX = "enc:v1:";

function deriveAes256Key(seed: string, domain: string): Buffer {
  return crypto.createHash("sha256").update(`${seed}:${domain}`).digest();
}

/**
 * Encrypts a UTF-8 secret using AES-256-GCM with a domain-separated key derived from `seed`.
 * Output format: `enc:v1:<iv_b64>:<authTag_b64>:<ciphertext_b64>`.
 */
export function encryptSecret(plaintext: string, seed: string, domain: string): string {
  const key = deriveAes256Key(seed, domain);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SECRET_BOX_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * Decrypts a value produced by `encryptSecret`. Unprefixed legacy plaintext passes through unchanged.
 */
export function decryptSecret(encoded: string, seed: string, domain: string): string {
  if (!encoded.startsWith(SECRET_BOX_PREFIX)) {
    return encoded;
  }
  const parts = encoded.slice(SECRET_BOX_PREFIX.length).split(":");
  if (parts.length !== 3) {
    throw new Error(`Malformed encrypted secret (${domain})`);
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveAes256Key(seed, domain);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}
