#!/usr/bin/env node
// Generates an ES256 private JWK with a `kid` for TECHNE_OAUTH_PRIVATE_JWK
// (confidential ATProto OAuth client_assertion via private_key_jwt).
//
// Usage:
//   node scripts/techne-oauth-key.mjs
// Store the JSON output ONLY in Cloudflare/GitHub secrets — never commit it.

import { webcrypto, randomBytes } from "node:crypto";

const keyPair = await webcrypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);
const jwk = await webcrypto.subtle.exportKey("jwk", keyPair.privateKey);
const kid = `cohere-${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString("hex")}`;
process.stdout.write(JSON.stringify({ ...jwk, kid, alg: "ES256", use: "sig" }) + "\n");
