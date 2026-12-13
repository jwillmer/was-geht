import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
} from "node:crypto";

/**
 * Web Push, on node:crypto and nothing else.
 *
 * Sending a push message needs two independent pieces of cryptography, and both are
 * standard-library work on Node 24:
 *
 *   - RFC 8291 `aes128gcm`: ECDH on P-256 against the browser's subscription key, HKDF-SHA256
 *     to a content key and nonce, one AES-128-GCM record. This is what makes the payload
 *     unreadable to the push service, which is a third party (Google's FCM, for a Chrome
 *     subscription) that has no business reading a family's plans.
 *   - RFC 8292 VAPID: an ES256 JWT that identifies this server to the push service.
 *
 * WHY NOT `web-push`. This project has four dependencies and treats that as a value, not an
 * accident. The library is ~1 500 lines plus a transitive tree, and everything it does is in
 * `node:crypto` — ECDH, HKDF, AES-GCM, ECDSA. The reason a hand-rolled crypto path is
 * defensible HERE and not in general is that RFC 8291 §5 publishes a complete worked example
 * with fixed inputs and expected ciphertext, and `crypto.test.ts` runs it. Every intermediate
 * in Appendix A is asserted too, so a failure says which step broke rather than "does not
 * match". Do not change this file without that test still passing.
 *
 * The private key is read from the environment by the caller and never logged, never stored
 * in the database, and never sent anywhere but a push endpoint's Authorization header.
 */

export const b64u = (b: Buffer): string => b.toString("base64url");
export const unb64u = (s: string): Buffer => Buffer.from(s, "base64url");

const hmac = (key: Buffer, data: Buffer): Buffer =>
  createHmac("sha256", key).update(data).digest();

/**
 * HKDF-SHA256, in the one shape this file needs.
 *
 * Extract-then-expand with a single expand round, which is valid because every output here is
 * 32 octets or fewer (IKM 32, CEK 16, nonce 12) and one HMAC block is 32. Written as the two
 * discrete HMAC steps RFC 8291 §3.4 spells out rather than via `crypto.hkdf`, so the code and
 * the specification's pseudocode can be read side by side.
 */
const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer =>
  hmac(hmac(salt, ikm), Buffer.concat([info, Buffer.of(0x01)])).subarray(0, length);

/** An ASCII label with the NUL octet the key-derivation infos all end with. */
const label = (s: string): Buffer => Buffer.concat([Buffer.from(s, "ascii"), Buffer.of(0x00)]);

const KEY_INFO_PREFIX = label("WebPush: info");
const CEK_INFO = label("Content-Encoding: aes128gcm");
const NONCE_INFO = label("Content-Encoding: nonce");

/**
 * The record size written into the header.
 *
 * RFC 8291 §4 requires a single record larger than plaintext + delimiter + tag, and a push
 * service need not accept more than 4096 octets of body at all, so there is exactly one
 * sensible value and it is a constant rather than an option.
 */
const RECORD_SIZE = 4096;

/** Header (86) + padding delimiter (1) + GCM tag (16) against a 4096-octet body. */
export const MAX_PLAINTEXT_BYTES = 3993;

/** What the browser handed us in `PushSubscription.getKey()`. */
export type SubscriptionKeys = {
  /** The user agent's P-256 public key, uncompressed point form, 65 octets. */
  p256dh: Buffer;
  /** The user agent's authentication secret, 16 octets. */
  auth: Buffer;
};

/** Every value RFC 8291 Appendix A names, so a broken step can be identified as that step. */
export type DerivedKeys = {
  asPublic: Buffer;
  ecdhSecret: Buffer;
  ikm: Buffer;
  cek: Buffer;
  nonce: Buffer;
};

/**
 * The RFC 8291 §3.4 key schedule, as its own function.
 *
 * Split out from `encryptPayload` so the test can assert each intermediate against
 * Appendix A rather than only the final ciphertext. When a hand-rolled key schedule breaks,
 * "the ECDH secret matches but the IKM does not" is a diagnosis; "the output differs" is not.
 */
export function deriveKeys(salt: Buffer, keys: SubscriptionKeys, asPrivate?: Buffer): DerivedKeys {
  // A NEW key pair per message, as RFC 8291 §3.1 requires. This is not the VAPID signing key
  // and must never be confused with it: that one is stable and identifies the server, this
  // one is ephemeral and exists only to agree a secret with this one subscription.
  const ecdh = createECDH("prime256v1");
  if (asPrivate) ecdh.setPrivateKey(asPrivate);
  else ecdh.generateKeys();

  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(keys.p256dh);

  // key_info = "WebPush: info" || 0x00 || ua_public || as_public  (RFC 8291 §3.3)
  const keyInfo = Buffer.concat([KEY_INFO_PREFIX, keys.p256dh, asPublic]);
  const ikm = hkdf(keys.auth, ecdhSecret, keyInfo, 32);

  return {
    asPublic,
    ecdhSecret,
    ikm,
    cek: hkdf(salt, ikm, CEK_INFO, 16),
    nonce: hkdf(salt, ikm, NONCE_INFO, 12),
  };
}

/**
 * Encrypts one push message body per RFC 8291.
 *
 * `salt` and `asPrivate` exist only so the RFC's worked example can be reproduced with its
 * fixed inputs. Production callers pass neither and get fresh randomness, which is what the
 * salt-reuse warning in RFC 8188 §2.1 requires.
 */
export function encryptPayload(
  plaintext: Buffer,
  keys: SubscriptionKeys,
  fixed?: { salt?: Buffer; asPrivate?: Buffer },
): Buffer {
  if (keys.p256dh.length !== 65 || keys.p256dh[0] !== 0x04) {
    throw new Error("p256dh must be a 65-octet uncompressed P-256 point");
  }
  if (keys.auth.length !== 16) throw new Error("auth secret must be 16 octets");
  if (plaintext.length > MAX_PLAINTEXT_BYTES) {
    throw new Error(`push payload is ${plaintext.length} octets; the limit is ${MAX_PLAINTEXT_BYTES}`);
  }

  const salt = fixed?.salt ?? randomBytes(16);
  const { asPublic, cek, nonce } = deriveKeys(salt, keys, fixed?.asPrivate);

  // salt (16) | rs (4, network order) | idlen (1) | keyid (65)  — RFC 8188 §2.1
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD_SIZE);
  const header = Buffer.concat([salt, rs, Buffer.of(asPublic.length), asPublic]);

  // 0x02 is the padding delimiter for the last (here: only) record. A receiver MUST reject
  // any other value, so it is not optional even with no padding after it.
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([
    cipher.update(plaintext),
    cipher.update(Buffer.of(0x02)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  return Buffer.concat([header, body]);
}

export type VapidKeys = {
  /** P-256 public key, uncompressed point form, 65 octets. */
  publicKey: Buffer;
  /** P-256 private scalar, 32 octets. */
  privateKey: Buffer;
  /** `mailto:` or `https:` contact URI (RFC 8292 §2.1). */
  subject: string;
};

/**
 * The signing key as a KeyObject, assembled from the raw scalar and point.
 *
 * Node will not sign with 32 loose octets, and the JWK route is the only way in that needs no
 * DER hand-assembly: a P-256 JWK is exactly the curve name, the two public coordinates and
 * the private scalar, all of which we have.
 */
function signingKey(keys: VapidKeys) {
  if (keys.publicKey.length !== 65 || keys.publicKey[0] !== 0x04) {
    throw new Error("VAPID_PUBLIC_KEY must be a 65-octet uncompressed P-256 point");
  }
  if (keys.privateKey.length !== 32) {
    throw new Error("VAPID_PRIVATE_KEY must be a 32-octet P-256 scalar");
  }
  return createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64u(keys.publicKey.subarray(1, 33)),
      y: b64u(keys.publicKey.subarray(33, 65)),
      d: b64u(keys.privateKey),
    },
  });
}

/** Twelve hours. RFC 8292 §2 caps `exp` at 24; half that leaves room for a slow clock. */
const TOKEN_LIFETIME_S = 12 * 60 * 60;

/**
 * The `Authorization: vapid t=..., k=...` header for one endpoint.
 *
 * `aud` is the endpoint's ORIGIN, not the endpoint — the token is deliberately reusable
 * across every subscription on the same push service, and binding it to the full URL would
 * both break that and leak which subscription is being written to.
 */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  now: Date = new Date(),
): string {
  const audience = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const claims = b64u(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(now.getTime() / 1000) + TOKEN_LIFETIME_S,
        sub: keys.subject,
      }),
      "utf8",
    ),
  );
  const signingInput = `${header}.${claims}`;

  // JWS wants the raw r||s pair, not the DER SEQUENCE OpenSSL emits by default. Getting this
  // wrong yields a well-formed token that every push service rejects with 401.
  const signature = sign(null, Buffer.from(signingInput, "ascii"), {
    key: signingKey(keys),
    dsaEncoding: "ieee-p1363",
  });

  return `vapid t=${signingInput}.${b64u(signature)}, k=${b64u(keys.publicKey)}`;
}

/**
 * Reads the VAPID keypair from the environment, or returns null.
 *
 * Null rather than a throw: a household that has not generated keys should still get an app
 * that runs, with push switched off and saying so, not a container that will not start.
 */
export function vapidFromEnv(env: NodeJS.ProcessEnv = process.env): VapidKeys | null {
  const publicKey = env["VAPID_PUBLIC_KEY"]?.trim();
  const privateKey = env["VAPID_PRIVATE_KEY"]?.trim();
  const subject = env["VAPID_SUBJECT"]?.trim();
  if (!publicKey || !privateKey || !subject) return null;

  const keys: VapidKeys = {
    publicKey: unb64u(publicKey),
    privateKey: unb64u(privateKey),
    subject,
  };
  // Fail loudly at startup on a malformed key rather than on the first notification the
  // family expects at six in the evening.
  signingKey(keys);
  return keys;
}
