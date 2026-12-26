import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { clientAddress, clientIpHeaderFrom, forwardedProto, requestIsSecure, requestOrigin } from "./origin.ts";

/** Only the headers are read, so a bare object is the whole of a request here. */
const req = (headers: Record<string, string>): IncomingMessage =>
  ({ headers } as unknown as IncomingMessage);

const FALLBACK = "http://localhost:8735";

test("a phone on the published port over plain http is not a secure context", () => {
  const r = req({ host: "192.168.1.50:8735" });
  assert.equal(requestIsSecure(r), false);
  assert.equal(requestOrigin(r, FALLBACK), "http://192.168.1.50:8735");
});

test("the same process, reached through the proxy, is", () => {
  const r = req({ host: "wohin.example.org", "x-forwarded-proto": "https" });
  assert.equal(requestIsSecure(r), true);
  assert.equal(requestOrigin(r, FALLBACK), "https://wohin.example.org");
});

test("loopback is a secure context but is still http", () => {
  // The pair that made this two functions instead of one: browsers grant http://localhost a
  // secure context, so push works there, but reporting `https://localhost:8735` would name an
  // address nothing is listening on.
  for (const host of ["localhost:8735", "127.0.0.1:8735", "[::1]:8735"]) {
    const r = req({ host });
    assert.equal(requestIsSecure(r), true, host);
    assert.equal(requestOrigin(r, FALLBACK), `http://${host}`, host);
  }
});

test("a proxy that terminated plain http is reported as insecure, not assumed", () => {
  const r = req({ host: "wohin.example.org", "x-forwarded-proto": "http" });
  assert.equal(requestIsSecure(r), false);
  assert.equal(requestOrigin(r, FALLBACK), "http://wohin.example.org");
});

test("a chain of proxies is read at the hop that faced the phone", () => {
  // Appended, not replaced: the first entry is the outermost hop, which is the one the phone
  // actually spoke to.
  const r = req({ host: "wohin.example.org", "x-forwarded-proto": "https, http" });
  assert.equal(forwardedProto(r), "https");
  assert.equal(requestIsSecure(r), true);
});

test("the header is read case- and whitespace-insensitively", () => {
  assert.equal(requestIsSecure(req({ host: "x", "x-forwarded-proto": "  HTTPS  " })), true);
});

test("a forwarded scheme beats the host, so a proxy on loopback is still believed", () => {
  // A proxy on the same machine forwards to 127.0.0.1 and its own hostname is what the phone
  // typed. If the host check ran first, an http deployment behind a loopback proxy would be
  // called secure on the strength of where it forwarded to.
  const r = req({ host: "127.0.0.1:8735", "x-forwarded-proto": "http" });
  assert.equal(requestIsSecure(r), false);
});

test("a host that merely starts with a loopback name is not loopback", () => {
  // `localhost.attacker.example` is a real hostname that resolves anywhere. It is not a
  // secure context, and prefix matching on the host is what would say otherwise.
  assert.equal(requestIsSecure(req({ host: "localhost.attacker.example" })), false);
});

test("the rest of 127.0.0.0/8 is loopback too, and lookalikes are not", () => {
  assert.equal(requestIsSecure(req({ host: "127.0.0.2:8735" })), true);
  assert.equal(requestIsSecure(req({ host: "127.1.2.3" })), true);
  // The class that matters: a hostname somebody else controls which merely LOOKS loopback.
  // A malformed port is not in this list on purpose — `localhost:garbage` has localhost as
  // its authority, no browser sends it, and nothing here authorises anything, so tightening
  // the port syntax would be complexity bought with nothing.
  for (const host of ["127.0.0.1.attacker.example", "1127.0.0.1", "localhost.attacker.example",
                      "notlocalhost", "::1.example"]) {
    assert.equal(requestIsSecure(req({ host })), false, host);
  }
});

test("an IPv6 literal keeps its brackets rather than being split at the first colon", () => {
  const r = req({ host: "[::1]:8735" });
  assert.equal(requestIsSecure(r), true);
  assert.equal(requestOrigin(r, FALLBACK), "http://[::1]:8735");
  // A routable v6 address is not loopback, and splitting on ":" would have made it "[".
  assert.equal(requestIsSecure(req({ host: "[2001:db8::1]:8735" })), false);
});

test("a request with no Host falls back rather than inventing an origin", () => {
  assert.equal(requestOrigin(req({}), FALLBACK), FALLBACK);
});

/** Headers and the socket's peer: `clientAddress` reads both. */
const peer = (headers: Record<string, string>, remoteAddress: string | undefined): IncomingMessage =>
  ({ headers, socket: { remoteAddress } } as unknown as IncomingMessage);

test("the client is the last hop the proxy appended, not whatever the caller wrote before it", () => {
  // Traefik appends the address it was connected from; anything earlier came from the client.
  assert.equal(clientAddress(peer({ "x-forwarded-for": "203.0.113.9" }, "172.18.0.2")), "203.0.113.9");
  assert.equal(
    clientAddress(peer({ "x-forwarded-for": "1.2.3.4, 5.6.7.8,  203.0.113.9 " }, "172.18.0.2")),
    "203.0.113.9",
  );
});

test("without a forwarded header the client is the socket's peer", () => {
  assert.equal(clientAddress(peer({}, "192.168.1.50")), "192.168.1.50");
  assert.equal(clientAddress(peer({ "x-forwarded-for": " , " }, "192.168.1.50")), "192.168.1.50");
  assert.equal(clientAddress(peer({}, undefined)), "unknown");
});

test("behind a CDN the client is the one its own header names, and only when that is configured", (t) => {
  const visitor = peer({ "x-forwarded-for": "198.51.100.1", "cf-connecting-ip": "203.0.113.9" }, "172.18.0.2");
  assert.equal(clientAddress(visitor, null), "198.51.100.1", "off by default: anybody can write that header");
  assert.equal(clientAddress(visitor, "cf-connecting-ip"), "203.0.113.9");
  assert.equal(clientAddress(peer({ "cf-connecting-ip": "2001:db8::7" }, "x"), "cf-connecting-ip"), "2001:db8::7");
  // Missing or not an address: as without the setting.
  for (const bad of ["", "nonsense", "1.2.3.4, 5.6.7.8"]) {
    assert.equal(
      clientAddress(peer({ "x-forwarded-for": "198.51.100.1", "cf-connecting-ip": bad }, "x"), "cf-connecting-ip"),
      "198.51.100.1",
      bad,
    );
  }

  const error = t.mock.method(console, "error", () => {});
  assert.equal(clientIpHeaderFrom(undefined), null);
  assert.equal(clientIpHeaderFrom(" CF-Connecting-IP "), "cf-connecting-ip");
  assert.equal(error.mock.callCount(), 0);
  assert.equal(clientIpHeaderFrom("cf connecting ip"), null);
  assert.equal(error.mock.callCount(), 1, "a typo is said, not guessed at");
});
