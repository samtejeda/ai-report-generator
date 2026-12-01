import { describe, expect, it } from "vitest";
import { totpCode } from "./totp.mjs";

// No database, no network, no server: everything here runs in the required `checks` job.

describe("totpCode (RFC 6238)", () => {
  // RFC 6238 appendix B, SHA-1, secret "12345678901234567890" (base32 below). The RFC lists 8 digits;
  // the app and authenticator apps use the last 6 of the same number.
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const vectors: [number, string][] = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ];
  for (const [seconds, code] of vectors) {
    it(`gives ${code} at ${seconds} s`, () => {
      expect(totpCode(secret, seconds * 1000)).toBe(code);
    });
  }
  it("accepts base32 padding and keeps leading zeros", () => {
    expect(totpCode(`${secret}====`, 1111111109 * 1000)).toBe("081804");
  });
  it("changes with the 30 s step and not inside it", () => {
    expect(totpCode(secret, 30_000)).toBe(totpCode(secret, 59_999));
    expect(totpCode(secret, 30_000)).not.toBe(totpCode(secret, 60_000));
  });
});
