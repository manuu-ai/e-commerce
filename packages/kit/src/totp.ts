import { createHmac, randomBytes } from "node:crypto";

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(buf: Buffer): string {
  let bits = 0, v = 0, out = "";
  for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += ALPHA[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += ALPHA[(v << (5 - bits)) & 31];
  return out;
}
export function unbase32(s: string): Buffer {
  let bits = 0, v = 0; const out: number[] = [];
  for (const ch of s.replace(/=+$/, "")) { v = (v << 5) | ALPHA.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export const newTotpSecret = () => base32(randomBytes(20));

/** RFC 6238 (HMAC-SHA1, 30s step, 6 digits). */
export function totp(secret: string, at: Date = new Date(), stepOffset = 0): string {
  const counter = Math.floor(at.getTime() / 30000) + stepOffset;
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", unbase32(secret)).update(b).digest();
  const o = h[h.length - 1]! & 15;
  const code = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(code % 1_000_000).padStart(6, "0");
}
export const verifyTotp = (secret: string, code: string, at = new Date()) => [-1, 0, 1].some((o) => totp(secret, at, o) === code);
