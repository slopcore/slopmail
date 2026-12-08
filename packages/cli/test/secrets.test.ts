import { createHash } from "node:crypto";
import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { newEnrollToken, newSessionSecret, newVapidKeys } from "../src/secrets.js";

const subtle = globalThis.crypto?.subtle ?? webcrypto.subtle;

function b64uEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function b64uDecode(input: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(input, "base64url");
  const out = new Uint8Array(new ArrayBuffer(buf.length));
  out.set(buf);
  return out;
}

describe("secrets", () => {
  it("newSessionSecret generates 32 random bytes as base64url without padding", () => {
    const a = newSessionSecret();
    const b = newSessionSecret();

    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b64uDecode(a)).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  it("newVapidKeys generates a P-256 keypair that signs and verifies a test JWT", async () => {
    const { publicKey, privateJwk } = await newVapidKeys();

    // Base64url without padding for 65-byte uncompressed point = 87 chars
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const rawPub = b64uDecode(publicKey);
    expect(rawPub).toHaveLength(65);
    expect(rawPub[0]).toBe(0x04);

    const parsedJwk = JSON.parse(privateJwk) as JsonWebKey;
    expect(parsedJwk.kty).toBe("EC");
    expect(parsedJwk.crv).toBe("P-256");
    expect(typeof parsedJwk.d).toBe("string");
    expect(typeof parsedJwk.x).toBe("string");
    expect(typeof parsedJwk.y).toBe("string");

    // Sign a test JWT with privateJwk
    const privKey = await subtle.importKey(
      "jwk",
      parsedJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );

    const enc = new TextEncoder();
    const header = b64uEncode(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const payload = b64uEncode(
      enc.encode(JSON.stringify({ aud: "https://push.example", exp: 1_900_000_000, sub: "mailto:postmaster@example.com" })),
    );
    const unsigned = `${header}.${payload}`;
    const signature = await subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privKey,
      enc.encode(unsigned),
    );

    // Verify with raw public key decoded from base64url
    const pubKey = await subtle.importKey(
      "raw",
      rawPub,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );

    const ok = await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pubKey,
      signature,
      enc.encode(unsigned),
    );
    expect(ok).toBe(true);

    const tampered = await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pubKey,
      signature,
      enc.encode(`${unsigned}x`),
    );
    expect(tampered).toBe(false);
  });

  it("newEnrollToken returns a 43-char base64url token, its sha256 hex hash, and now + 3600000", () => {
    const now = 1_700_000_000_000;
    const first = newEnrollToken(now);
    const second = newEnrollToken(now);

    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b64uDecode(first.token)).toHaveLength(32);

    const expectedHash = createHash("sha256").update(first.token).digest("hex");
    expect(first.hash).toBe(expectedHash);
    expect(first.expiresAt).toBe(now + 3_600_000);
    expect(first.token).not.toBe(second.token);
  });
});
