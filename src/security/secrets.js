/**
 * Company secret encryption at rest.
 * If SECRETS_ENCRYPTION_KEY is set (32 bytes, hex or base64) → AES-256-GCM.
 * If not set → reversible base64 "obfuscation" with an `obf:` marker. That is NOT
 * secure; production MUST set SECRETS_ENCRYPTION_KEY. (Documented TODO.)
 */
import crypto from "crypto";
import { config } from "../config.js";

function key() {
  const raw = config.secretsEncryptionKey;
  if (!raw) return null;
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return buf.length === 32 ? buf : crypto.createHash("sha256").update(raw).digest();
}

export function encryptSecret(plain) {
  const k = key();
  const value = String(plain ?? "");
  if (!k) return `obf:${Buffer.from(value, "utf8").toString("base64")}`;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${Buffer.concat([iv, tag, enc]).toString("base64")}`;
}

export function decryptSecret(stored) {
  const s = String(stored ?? "");
  if (s.startsWith("obf:")) return Buffer.from(s.slice(4), "base64").toString("utf8");
  if (!s.startsWith("enc:")) return s;
  const k = key();
  if (!k) return "";
  const buf = Buffer.from(s.slice(4), "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", k, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

export function encryptionStatus() {
  return { enabled: Boolean(key()), algorithm: key() ? "aes-256-gcm" : "none (obfuscation only)" };
}
