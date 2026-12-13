import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createVerify } from "node:crypto";
import {
  b64u,
  deriveKeys,
  encryptPayload,
  MAX_PLAINTEXT_BYTES,
  unb64u,
  vapidAuthorization,
  vapidFromEnv,
} from "./crypto.ts";

/**
 * RFC 8291 §5 and Appendix A, transcribed from the RFC's own text.
 *
 * This is the test that makes a hand-rolled Web Push encryption defensible instead of
 * reckless. Every value below is copied from the published worked example, whitespace
 * removed; nothing here was produced by this implementation. If these stop passing, the
 * encryption is wrong and the correct response is to fix it or to adopt `web-push` — not to
 * adjust the expectations.
 */
const VECTOR = {
  plaintext: "When I grow up, I want to be a watermelon",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",

  // Appendix A intermediates.
  ecdhSecret: "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs",
  ikm: "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg",
  cek: "oIhVW04MRdy2XN9CiKLxTg",
  nonce: "4h_95klXJ5E_qnoN",

  // §5: the complete body, header and ciphertext together.
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
} as const;

const subscriptionKeys = {
  p256dh: unb64u(VECTOR.uaPublic),
  auth: unb64u(VECTOR.authSecret),
};

test("RFC 8291 Appendix A: the key schedule reproduces every published intermediate", () => {
  const derived = deriveKeys(unb64u(VECTOR.salt), subscriptionKeys, unb64u(VECTOR.asPrivate));

  // Asserted one at a time on purpose: a failure names the step that broke.
  assert.equal(b64u(derived.asPublic), VECTOR.asPublic, "application server public key");
  assert.equal(b64u(derived.ecdhSecret), VECTOR.ecdhSecret, "ECDH shared secret");
  assert.equal(b64u(derived.ikm), VECTOR.ikm, "input keying material");
  assert.equal(b64u(derived.cek), VECTOR.cek, "content encryption key");
  assert.equal(b64u(derived.nonce), VECTOR.nonce, "nonce");
});

test("RFC 8291 §5: the encrypted body matches the published example byte for byte", () => {
  const body = encryptPayload(Buffer.from(VECTOR.plaintext, "ascii"), subscriptionKeys, {
    salt: unb64u(VECTOR.salt),
    asPrivate: unb64u(VECTOR.asPrivate),
  });

  assert.equal(b64u(body), VECTOR.body);
});

test("the header is the 86 octets RFC 8188 §2.1 lays out", () => {
  const body = encryptPayload(Buffer.from(VECTOR.plaintext, "ascii"), subscriptionKeys, {
    salt: unb64u(VECTOR.salt),
    asPrivate: unb64u(VECTOR.asPrivate),
  });

  assert.deepEqual(body.subarray(0, 16), unb64u(VECTOR.salt), "salt");
  assert.equal(body.readUInt32BE(16), 4096, "record size");
  assert.equal(body[20], 65, "keyid length");
  assert.deepEqual(body.subarray(21, 86), unb64u(VECTOR.asPublic), "keyid is the server key");
  // plaintext + delimiter + tag
  assert.equal(body.length, 86 + VECTOR.plaintext.length + 1 + 16);
});

test("a fresh salt and key pair are used when none are supplied", () => {
  const a = encryptPayload(Buffer.from("hallo"), subscriptionKeys);
  const b = encryptPayload(Buffer.from("hallo"), subscriptionKeys);

  // Reusing a salt with the same keying material is precisely what RFC 8188 §2.1 forbids.
  assert.notEqual(b64u(a.subarray(0, 16)), b64u(b.subarray(0, 16)), "salt must differ");
  assert.notEqual(b64u(a.subarray(21, 86)), b64u(b.subarray(21, 86)), "keyid must differ");
});

test("a malformed subscription key is refused rather than encrypted against", () => {
  assert.throws(
    () => encryptPayload(Buffer.from("x"), { p256dh: Buffer.alloc(65), auth: Buffer.alloc(16) }),
    /uncompressed P-256 point/,
  );
  assert.throws(
    () => encryptPayload(Buffer.from("x"), { p256dh: unb64u(VECTOR.uaPublic), auth: Buffer.alloc(8) }),
    /16 octets/,
  );
});

test("an oversized payload is refused before the push service rejects it", () => {
  assert.throws(
    () => encryptPayload(Buffer.alloc(MAX_PLAINTEXT_BYTES + 1), subscriptionKeys),
    /the limit is 3993/,
  );
  assert.doesNotThrow(() => encryptPayload(Buffer.alloc(MAX_PLAINTEXT_BYTES), subscriptionKeys));
});

/**
 * VAPID, RFC 8292.
 *
 * There is no published vector for this one, so the test verifies the signature with the
 * matching public key and checks the claims the push service actually enforces. A token that
 * verifies under its own `k=` parameter is the property that matters: the failure mode this
 * catches is the DER-versus-raw signature encoding, which produces a token that looks
 * perfectly well formed and is rejected by every push service with a 401.
 */
const VAPID = {
  publicKey: unb64u(VECTOR.asPublic),
  privateKey: unb64u(VECTOR.asPrivate),
  subject: "mailto:jan@example.invalid",
};

test("the VAPID token verifies under the key it advertises", () => {
  const now = new Date("2026-09-01T10:00:00Z");
  const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc123", VAPID, now);

  const match = /^vapid t=([\w-]+\.[\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(match, `unexpected header shape: ${header}`);
  const [, signingInput, signature, advertisedKey] = match as unknown as [
    string,
    string,
    string,
    string,
  ];

  assert.equal(advertisedKey, VECTOR.asPublic, "k= must be the signing key");

  const key = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64u(VAPID.publicKey.subarray(1, 33)),
      y: b64u(VAPID.publicKey.subarray(33, 65)),
    },
  });
  const verified = createVerify("sha256")
    .update(signingInput)
    .verify({ key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  assert.ok(verified, "ES256 signature must verify — check the r||s encoding");
});

test("the token is bound to the push service's origin, not to the subscription URL", () => {
  const now = new Date("2026-09-01T10:00:00Z");
  const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc123", VAPID, now);
  const claims = JSON.parse(
    unb64u(header.slice("vapid t=".length).split(".")[1] as string).toString("utf8"),
  ) as { aud: string; exp: number; sub: string };

  // The full endpoint would both defeat reuse across subscriptions and tell the push service
  // which endpoint the token was minted for.
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.sub, VAPID.subject);
  assert.equal(claims.exp, Math.floor(now.getTime() / 1000) + 12 * 60 * 60);
  // RFC 8292 §2: never more than 24 hours out.
  assert.ok(claims.exp - Math.floor(now.getTime() / 1000) <= 24 * 60 * 60);
});

test("the JWT header names ES256, which is the only algorithm VAPID permits", () => {
  const header = vapidAuthorization("https://push.example.net/p/x", VAPID);
  const jwtHeader = JSON.parse(
    unb64u(header.slice("vapid t=".length).split(".")[0] as string).toString("utf8"),
  ) as { typ: string; alg: string };
  assert.deepEqual(jwtHeader, { typ: "JWT", alg: "ES256" });
});

test("push stays off, rather than crashing the server, when no keys are configured", () => {
  assert.equal(vapidFromEnv({}), null);
  assert.equal(vapidFromEnv({ VAPID_PUBLIC_KEY: VECTOR.asPublic }), null);
  assert.equal(
    vapidFromEnv({ VAPID_PUBLIC_KEY: VECTOR.asPublic, VAPID_PRIVATE_KEY: VECTOR.asPrivate }),
    null,
    "a keypair with no subject is not usable: RFC 8292 wants a contact URI",
  );

  const keys = vapidFromEnv({
    VAPID_PUBLIC_KEY: VECTOR.asPublic,
    VAPID_PRIVATE_KEY: VECTOR.asPrivate,
    VAPID_SUBJECT: "mailto:jan@example.invalid",
  });
  assert.ok(keys);
  assert.equal(b64u(keys.publicKey), VECTOR.asPublic);
});

test("a malformed key in the environment fails at startup, not at six in the evening", () => {
  assert.throws(
    () =>
      vapidFromEnv({
        VAPID_PUBLIC_KEY: VECTOR.asPublic,
        VAPID_PRIVATE_KEY: b64u(Buffer.alloc(16)),
        VAPID_SUBJECT: "mailto:jan@example.invalid",
      }),
    /32-octet P-256 scalar/,
  );
});
