// RFC 6238 time-based one-time password (SHA-1, 30 s step, 6 digits): what an authenticator app
// does. One copy, shared by the integration harness (lib/auth/integration-harness.ts) and the
// smoke test (scripts/ci/smoke.mjs). Pure: no environment, no network. Plain Node, no dependencies.
import { createHmac } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** @param {string} secret base32 secret (padding allowed) @param {number} [at] epoch milliseconds @returns {string} */
export function totpCode(secret, at = Date.now()) {
  let bits = "";
  for (const ch of secret.replace(/=+$/, "")) bits += B32.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < key.length; i++) key[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac("sha1", key).update(counter).digest();
  const off = h[h.length - 1] & 0xf;
  const n = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
