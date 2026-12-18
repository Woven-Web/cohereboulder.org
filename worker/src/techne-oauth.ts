// Sign in with Techne — server-side ATProto OAuth 2.1 client for Cloudflare Workers.
//
// Pure Web Crypto API (ES256 DPoP, PKCE S256, optional private_key_jwt client assertion)
// with D1 persistence (migration 0017_techne_oauth.sql):
//   GET  /techne/client-metadata.json   OAuth client metadata (client_id = this URL)
//   GET  /techne/jwks.json              public signing key (only when TECHNE_OAUTH_PRIVATE_JWK is set)
//   GET|POST /techne/signin             PAR + PKCE + DPoP + browser nonce cookie → PDS authorize
//   GET  /techne/callback               atomic state consume, nonce CSRF check, iss + DID/PDS issuer
//                                       pinning, code exchange, PDS getSession (email), httpOnly cookie
//   POST /techne/signout                CSRF-checked sign-out, deletes web session, revokes grant if last
//
// Security invariants:
//   * No tokens or private JWKs ever reach the browser or logs.
//   * Full issuer verification on every callback: DID doc (PLC) → #atproto_pds →
//     /.well-known/oauth-protected-resource → /.well-known/oauth-authorization-server → issuer === iss.
//   * Browser-bound nonce cookie prevents login CSRF; state rows are consumed atomically (DELETE RETURNING).
//   * Only home-PDS accounts (pds.techne.town / TECHNE_PDS_URL) have emailConfirmed trusted.

import { crossSiteRefusal } from "./csrf";

export const DEFAULT_TECHNE_PDS_URL = "https://pds.techne.town";
export const DEFAULT_TECHNE_PLC_URL = "https://plc.directory";
export const DEFAULT_TECHNE_PLATFORM_DID = "did:web:techne.computer";

const STATE_TTL_MS = 10 * 60 * 1000;
const WEB_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const NONCE_COOKIE_TTL_SECONDS = 3600;
const NONCE_KEEP = 3;
const MAX_HANDBACKS = 2;
const UPSTREAM_TIMEOUT_MS = 8_000;
const REVOKE_TIMEOUT_MS = 3_000;
const MIN_RETRY_BUDGET_MS = 2_000;
const REFRESH_LEEWAY_MS = 60_000;

export interface TechneOAuthEnv {
  cohere?: D1Database;
  COHERE_AUTH?: KVNamespace;
  PUBLIC_BASE_URL?: string;
  REGENOS_LOGIN_ENABLED?: string;
  REGENOS_BASE_URL?: string;
  REGENOS_COLLECTIVE_DID?: string;
  REGENOS_SERVICE_TOKEN?: string;
  AUTO_MEMBER_ON_SIGNIN?: string;
  /** Optional ES256 private JWK (with `kid`) for confidential private_key_jwt auth. Falls back to "none" when unset. */
  TECHNE_OAUTH_PRIVATE_JWK?: string;
  /** Home PDS origin (default https://pds.techne.town). Override only in local/hermetic tests. */
  TECHNE_PDS_URL?: string;
  /** PLC directory origin (default https://plc.directory). Override only in local/hermetic tests. */
  TECHNE_PLC_URL?: string;
  /** Platform AppView DID (default did:web:techne.computer). */
  TECHNE_PLATFORM_DID?: string;
}

export interface TechneSession {
  did: string;
  handle: string | null;
  email: string | null;
  emailConfirmed: boolean;
  homeAccount: boolean;
  sessionHash: string;
}

interface OAuthStateRow {
  state: string;
  nonce: string;
  code_verifier: string;
  dpop_jwk: string;
  dpop_nonce: string | null;
  issuer: string;
  pds_url: string;
  token_endpoint: string;
  revocation_endpoint: string | null;
  return_to: string;
  hops: number;
  expires_at: string;
}

interface OAuthSessionRow {
  did: string;
  pds_url: string;
  issuer: string;
  token_endpoint: string;
  revocation_endpoint: string | null;
  access_token: string;
  refresh_token: string | null;
  expires_at: string | null;
  dpop_jwk: string;
  dpop_nonce: string | null;
  scope: string | null;
  handle: string | null;
  email: string | null;
  email_confirmed: number;
  home_account: number;
  refresh_lock_until?: string | null;
}

interface AuthServerMeta {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  pushed_authorization_request_endpoint: string;
  revocation_endpoint: string | null;
}

const HANDLE_SYNTAX = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const PLC_DID_RE = /^did:plc:[a-z0-9]{1,64}$/;
const LOOPBACK_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;

// ------------------------------------------------------------------ crypto / encoding

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlJson(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

function randomBase64url(numBytes = 32): string {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string): Promise<string> {
  return [...(await sha256Bytes(value))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64url(value: string): Promise<string> {
  return base64url(await sha256Bytes(value));
}

function publicJwkOf(jwk: JsonWebKey): Record<string, unknown> {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

async function generateDpopJwk(): Promise<JsonWebKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
}

async function signEs256Jwt(
  privateJwk: JsonWebKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const cleanJwk: JsonWebKey = {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
    d: privateJwk.d,
  };
  const key = await crypto.subtle.importKey(
    "jwk",
    cleanJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signingInput = `${base64urlJson(header)}.${base64urlJson(payload)}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64url(new Uint8Array(sig))}`;
}

async function makeDpopProof(
  dpopJwk: JsonWebKey,
  method: string,
  targetUrl: string,
  opts: { nonce?: string | null; accessToken?: string } = {},
): Promise<string> {
  const u = new URL(targetUrl);
  const htu = `${u.origin}${u.pathname}`;
  const payload: Record<string, unknown> = {
    jti: randomBase64url(16),
    htm: method.toUpperCase(),
    htu,
    iat: Math.floor(Date.now() / 1000),
  };
  if (opts.nonce) payload.nonce = opts.nonce;
  if (opts.accessToken) payload.ath = await sha256Base64url(opts.accessToken);
  return signEs256Jwt(dpopJwk, { typ: "dpop+jwt", alg: "ES256", jwk: publicJwkOf(dpopJwk) }, payload);
}

interface ParsedClientKey {
  jwk: JsonWebKey & { kid: string };
  publicJwk: Record<string, unknown>;
}

function parseClientKey(env: TechneOAuthEnv): ParsedClientKey | null {
  const raw = env.TECHNE_OAUTH_PRIVATE_JWK?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as JsonWebKey & { kid?: unknown };
    if (
      parsed.kty !== "EC" ||
      parsed.crv !== "P-256" ||
      typeof parsed.d !== "string" ||
      typeof parsed.x !== "string" ||
      typeof parsed.y !== "string" ||
      typeof parsed.kid !== "string" ||
      !parsed.kid
    ) {
      return null;
    }
    return {
      jwk: parsed as JsonWebKey & { kid: string },
      publicJwk: { kty: "EC", crv: "P-256", x: parsed.x, y: parsed.y, kid: parsed.kid, alg: "ES256", use: "sig" },
    };
  } catch {
    return null;
  }
}

async function makeClientAssertion(key: ParsedClientKey, clientId: string, audience: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signEs256Jwt(
    key.jwk,
    { alg: "ES256", typ: "JWT", kid: key.jwk.kid },
    { iss: clientId, sub: clientId, aud: audience, jti: randomBase64url(16), iat: now, exp: now + 60 },
  );
}

// ------------------------------------------------------------------ config & cookies

export function isTechneEnabled(env: TechneOAuthEnv): boolean {
  return env.REGENOS_LOGIN_ENABLED?.trim() === "true";
}

export function homePdsUrl(env: TechneOAuthEnv): string {
  return (env.TECHNE_PDS_URL?.trim() || DEFAULT_TECHNE_PDS_URL).replace(/\/+$/, "");
}

export function plcDirectoryUrl(env: TechneOAuthEnv): string {
  return (env.TECHNE_PLC_URL?.trim() || DEFAULT_TECHNE_PLC_URL).replace(/\/+$/, "");
}

export function platformDid(env: TechneOAuthEnv): string {
  return env.TECHNE_PLATFORM_DID?.trim() || DEFAULT_TECHNE_PLATFORM_DID;
}

export function platformProxyHeader(env: TechneOAuthEnv): string {
  return `${platformDid(env)}#atproto_appview`;
}

export function publicOrigin(env: TechneOAuthEnv, requestUrl: URL): string {
  const configured = env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
  if (configured && LOOPBACK_RE.test(configured)) {
    return configured;
  }
  if (requestUrl.hostname === "127.0.0.1" || requestUrl.hostname === "localhost") {
    return requestUrl.origin;
  }
  return configured || requestUrl.origin;
}

export function sessionCookieName(secure: boolean): string {
  return secure ? "__Host-cohere_techne" : "cohere_techne";
}

export function nonceCookieName(secure: boolean): string {
  return secure ? "__Host-cohere_oauth_start" : "cohere_oauth_start";
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return part.slice(idx + 1).trim();
  }
  return null;
}

export function hasTechneSessionCookie(request: Request): boolean {
  const header = request.headers.get("Cookie");
  return Boolean(readCookie(header, "__Host-cohere_techne") || readCookie(header, "cohere_techne"));
}

export async function sessionCookieHash(request: Request): Promise<string | null> {
  const raw = readRawSessionCookie(request);
  return raw ? sha256Hex(raw) : null;
}

function readRawSessionCookie(request: Request): string | null {
  const header = request.headers.get("Cookie");
  const value = readCookie(header, "__Host-cohere_techne") || readCookie(header, "cohere_techne");
  return value && /^[A-Za-z0-9_-]{32,128}$/.test(value) ? value : null;
}

function formatCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  const parts = [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function parseNonces(raw: string | null): string[] {
  return (raw ?? "").split(".").filter((n) => /^[A-Za-z0-9_-]{16,64}$/.test(n));
}

function addNonce(raw: string | null, nonce: string): string {
  return [nonce, ...parseNonces(raw).filter((n) => n !== nonce)].slice(0, NONCE_KEEP).join(".");
}

function removeNonce(raw: string | null, nonce: string): string {
  return parseNonces(raw).filter((n) => n !== nonce).join(".");
}

export function safeReturnTo(raw: string | null | undefined, fallback = "/events"): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return fallback;
  if (Array.from(raw).some((ch) => ch === "\\" || ch.charCodeAt(0) <= 32)) return fallback;
  try {
    const base = "https://cohere.invalid";
    const parsed = new URL(raw, base);
    if (parsed.origin !== base || parsed.pathname === "/login") return fallback;
    if (parsed.pathname === "/" && !parsed.search && !parsed.hash) return fallback;
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return fallback;
  }
}

export function techneScopes(env: TechneOAuthEnv): string[] {
  const aud = `${platformDid(env)}%23atproto_appview`;
  return [
    "atproto",
    "transition:email",
    "repo:community.lexicon.calendar.rsvp",
    `rpc:pub.techne.draft.sync.indexRecord?aud=${aud}`,
    `rpc:pub.techne.draft.identity.writeAsCollective?aud=${aud}`,
    `rpc:social.scenius.createEvent?aud=${aud}`,
    `rpc:social.scenius.updateEvent?aud=${aud}`,
    `rpc:social.scenius.deleteEvent?aud=${aud}`,
    `rpc:social.scenius.listCirclePosts?aud=${aud}`,
    `rpc:social.scenius.getCircleThread?aud=${aud}`,
    `rpc:social.scenius.createCirclePost?aud=${aud}`,
    `rpc:social.scenius.deleteCirclePost?aud=${aud}`,
    `rpc:social.scenius.listCircleProfiles?aud=${aud}`,
    `rpc:social.scenius.putCircleProfile?aud=${aud}`,
    `rpc:social.scenius.deleteCircleProfile?aud=${aud}`,
  ];
}

export async function clientMetadataDoc(env: TechneOAuthEnv, origin: string): Promise<Record<string, unknown>> {
  const key = parseClientKey(env);
  const base: Record<string, unknown> = {
    client_id: `${origin}/techne/client-metadata.json`,
    client_name: "COhere Boulder",
    client_uri: origin,
    logo_uri: `${origin}/cohere-icon-192.png`,
    application_type: "web",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    redirect_uris: [`${origin}/techne/callback`],
    scope: techneScopes(env).join(" "),
    dpop_bound_access_tokens: true,
    token_endpoint_auth_method: key ? "private_key_jwt" : "none",
  };
  if (key) {
    base.token_endpoint_auth_signing_alg = "ES256";
    base.jwks_uri = `${origin}/techne/jwks.json`;
  }
  return base;
}

// ------------------------------------------------------------------ DID & discovery

/** Keep only `alsoKnownAs` entries that are valid handles or URLs (drops Techne's `at://did:plc:...` account links). */
export function tidyDidDoc<T>(doc: T): T {
  if (!doc || typeof doc !== "object") return doc;
  const aka = (doc as { alsoKnownAs?: unknown }).alsoKnownAs;
  if (!Array.isArray(aka)) return doc;
  const kept = aka.filter((entry): entry is string => {
    if (typeof entry !== "string") return false;
    if (entry.startsWith("at://")) return HANDLE_SYNTAX.test(entry.slice(5).toLowerCase());
    try {
      new URL(entry);
      return true;
    } catch {
      return false;
    }
  });
  return { ...doc, alsoKnownAs: kept };
}

function isAllowedUpstreamUrl(rawUrl: string, env: TechneOAuthEnv): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "https:") return true;
    // Allow loopback HTTP ONLY when explicitly pointed at a local mock PDS/PLC in dev/e2e.
    if (LOOPBACK_RE.test(u.origin)) {
      const allowedOrigins = [env.TECHNE_PDS_URL, env.TECHNE_PLC_URL, env.REGENOS_BASE_URL]
        .filter((v): v is string => typeof v === "string" && LOOPBACK_RE.test(v.trim().replace(/\/+$/, "")))
        .map((v) => new URL(v.trim()).origin);
      return allowedOrigins.includes(u.origin);
    }
    return false;
  } catch {
    return false;
  }
}

async function fetchJsonStrict(url: string, env: TechneOAuthEnv): Promise<Record<string, unknown>> {
  if (!isAllowedUpstreamUrl(url, env)) throw new Error(`disallowed upstream url: ${url}`);
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) throw new Error(`unexpected redirect from ${new URL(url).pathname}`);
  if (!res.ok) throw new Error(`upstream ${new URL(url).pathname} returned ${res.status}`);
  const body = (await res.json()) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid JSON object");
  return body as Record<string, unknown>;
}

async function resolveDidDocument(did: string, env: TechneOAuthEnv): Promise<{ pds: string; handle: string | null }> {
  if (!PLC_DID_RE.test(did)) throw new Error("not a did:plc account");
  const plc = plcDirectoryUrl(env);
  const rawDoc = await fetchJsonStrict(`${plc}/${did}`, env);
  const doc = tidyDidDoc(rawDoc) as {
    id?: unknown;
    alsoKnownAs?: unknown[];
    service?: { id?: unknown; type?: unknown; serviceEndpoint?: unknown }[];
  };
  if (doc.id !== did) throw new Error("DID document id mismatch");
  const pdsService = (Array.isArray(doc.service) ? doc.service : []).find(
    (s) => s && (s.id === "#atproto_pds" || s.id === `${did}#atproto_pds`) && typeof s.serviceEndpoint === "string",
  );
  const pds = typeof pdsService?.serviceEndpoint === "string" ? pdsService.serviceEndpoint.replace(/\/+$/, "") : "";
  if (!pds || !isAllowedUpstreamUrl(pds, env)) throw new Error("DID document has no valid PDS");
  const handleEntry = (Array.isArray(doc.alsoKnownAs) ? doc.alsoKnownAs : []).find(
    (a): a is string => typeof a === "string" && a.startsWith("at://"),
  );
  return { pds, handle: handleEntry ? handleEntry.slice(5).toLowerCase() : null };
}

async function discoverAuthServer(pdsUrl: string, env: TechneOAuthEnv): Promise<AuthServerMeta> {
  const resource = await fetchJsonStrict(`${pdsUrl}/.well-known/oauth-protected-resource`, env);
  const servers = resource.authorization_servers;
  const authServer =
    Array.isArray(servers) && typeof servers[0] === "string" ? servers[0].replace(/\/+$/, "") : "";
  if (!authServer || !isAllowedUpstreamUrl(authServer, env)) {
    throw new Error("PDS names no valid authorization server");
  }
  const meta = await fetchJsonStrict(`${authServer}/.well-known/oauth-authorization-server`, env);
  const issuer = typeof meta.issuer === "string" ? meta.issuer.replace(/\/+$/, "") : "";
  const authorization_endpoint = typeof meta.authorization_endpoint === "string" ? meta.authorization_endpoint : "";
  const token_endpoint = typeof meta.token_endpoint === "string" ? meta.token_endpoint : "";
  const pushed_authorization_request_endpoint =
    typeof meta.pushed_authorization_request_endpoint === "string" ? meta.pushed_authorization_request_endpoint : "";
  const revocation_endpoint = typeof meta.revocation_endpoint === "string" ? meta.revocation_endpoint : null;
  if (
    !issuer ||
    !authorization_endpoint ||
    !token_endpoint ||
    !pushed_authorization_request_endpoint ||
    !isAllowedUpstreamUrl(token_endpoint, env) ||
    !isAllowedUpstreamUrl(pushed_authorization_request_endpoint, env) ||
    !isAllowedUpstreamUrl(authorization_endpoint, env)
  ) {
    throw new Error("incomplete authorization server metadata");
  }
  return {
    issuer,
    authorization_endpoint,
    token_endpoint,
    pushed_authorization_request_endpoint,
    revocation_endpoint: revocation_endpoint && isAllowedUpstreamUrl(revocation_endpoint, env) ? revocation_endpoint : null,
  };
}

async function resolveTargetPds(hint: string | null, env: TechneOAuthEnv): Promise<string> {
  const cleaned = hint?.trim().replace(/^@/, "");
  if (!cleaned) return homePdsUrl(env);
  if (PLC_DID_RE.test(cleaned)) {
    return (await resolveDidDocument(cleaned, env)).pds;
  }
  if (!HANDLE_SYNTAX.test(cleaned)) return homePdsUrl(env);
  const resolveUrl = `${homePdsUrl(env)}/xrpc/com.atproto.identity.resolveHandle?${new URLSearchParams({ handle: cleaned.toLowerCase() })}`;
  try {
    const resolved = await fetchJsonStrict(resolveUrl, env);
    if (typeof resolved.did === "string" && PLC_DID_RE.test(resolved.did)) {
      return (await resolveDidDocument(resolved.did, env)).pds;
    }
  } catch {
    // Fall back to home PDS which can handle/hand-back unknown accounts.
  }
  return homePdsUrl(env);
}

// ------------------------------------------------------------------ DPoP + OAuth HTTP helpers

async function dpopFormPost(
  endpoint: string,
  params: URLSearchParams,
  dpopJwk: JsonWebKey,
  initialNonce: string | null,
  env: TechneOAuthEnv,
  issuer: string,
  clientId: string,
  /** Absolute epoch ms both token calls (with the nonce retry) must finish by. */
  deadline?: number,
): Promise<{ res: Response; body: Record<string, unknown>; dpopNonce: string | null }> {
  const key = parseClientKey(env);
  let nonce = initialNonce;

  const attempt = async (): Promise<{ res: Response; body: Record<string, unknown>; nextNonce: string | null }> => {
    const form = new URLSearchParams(params);
    if (key) {
      form.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
      form.set("client_assertion", await makeClientAssertion(key, clientId, issuer));
    }
    const dpop = await makeDpopProof(dpopJwk, "POST", endpoint, { nonce });
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        DPoP: dpop,
      },
      body: form.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(
        deadline === undefined ? UPSTREAM_TIMEOUT_MS : Math.max(1, Math.min(UPSTREAM_TIMEOUT_MS, deadline - Date.now())),
      ),
    });
    if (res.status >= 300 && res.status < 400) throw new Error("unexpected redirect from token/PAR endpoint");
    const nextNonce = res.headers.get("dpop-nonce") || nonce;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { res, body, nextNonce };
  };

  let first = await attempt();
  if (
    !first.res.ok &&
    (first.body.error === "use_dpop_nonce" || first.res.headers.get("www-authenticate")?.includes("use_dpop_nonce")) &&
    first.nextNonce &&
    first.nextNonce !== nonce &&
    // A refresh POST sent with almost no time left could rotate the token server-side and be aborted
    // before we store the answer; better to fail now with the old token still valid.
    (deadline === undefined || deadline - Date.now() >= MIN_RETRY_BUDGET_MS)
  ) {
    nonce = first.nextNonce;
    first = await attempt();
  }
  return { res: first.res, body: first.body, dpopNonce: first.nextNonce };
}

function jsonResponse(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

function redirectLoginError(origin: string, code: string, returnTo?: string): Response {
  const dest = new URL("/login", origin);
  dest.searchParams.set("error", code);
  if (returnTo && returnTo !== "/events") dest.searchParams.set("returnTo", returnTo);
  return new Response(null, { status: 303, headers: { Location: dest.toString(), "Cache-Control": "no-store" } });
}

function isMissingTableError(err: unknown): boolean {
  return /no such table/i.test(String((err as Error)?.message ?? err));
}

async function pruneExpired(db: D1Database, nowIso: string): Promise<void> {
  await Promise.all([
    db.prepare("DELETE FROM techne_oauth_states WHERE expires_at <= ?1").bind(nowIso).run().catch(() => {}),
    db.prepare("DELETE FROM techne_web_sessions WHERE expires_at <= ?1").bind(nowIso).run().catch(() => {}),
  ]);
}

// ------------------------------------------------------------------ signin & callback

async function startAuthorization(
  env: TechneOAuthEnv,
  requestUrl: URL,
  opts: {
    returnTo: string;
    prompt?: string | null;
    hint?: string | null;
    existingNonceCookie: string | null;
    reuseNonce?: string;
    hops?: number;
  },
): Promise<Response> {
  const db = env.cohere;
  const origin = publicOrigin(env, requestUrl);
  const secure = origin.startsWith("https://");
  if (!db) return redirectLoginError(origin, "techne", opts.returnTo);

  const clientId = `${origin}/techne/client-metadata.json`;
  const redirectUri = `${origin}/techne/callback`;

  try {
    const targetPds = await resolveTargetPds(opts.hint ?? null, env);
    const meta = await discoverAuthServer(targetPds, env);
    const state = randomBase64url(32);
    const nonce = opts.reuseNonce ?? randomBase64url(24);
    const codeVerifier = randomBase64url(32);
    const codeChallenge = await sha256Base64url(codeVerifier);
    const dpopJwk = await generateDpopJwk();

    const parParams = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: techneScopes(env).join(" "),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    if (opts.prompt === "create") parParams.set("prompt", "create");
    if (opts.hint?.trim()) parParams.set("login_hint", opts.hint.trim().replace(/^@/, ""));

    const par = await dpopFormPost(
      meta.pushed_authorization_request_endpoint,
      parParams,
      dpopJwk,
      null,
      env,
      meta.issuer,
      clientId,
    );
    if (!par.res.ok || typeof par.body.request_uri !== "string") {
      console.warn("[techne] PAR failed:", par.res.status, par.body.error ?? "");
      return redirectLoginError(origin, "techne", opts.returnTo);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + STATE_TTL_MS).toISOString();
    await db
      .prepare(
        `INSERT INTO techne_oauth_states
         (state, nonce, code_verifier, dpop_jwk, dpop_nonce, issuer, pds_url, token_endpoint, revocation_endpoint, return_to, hops, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
      )
      .bind(
        state,
        nonce,
        codeVerifier,
        JSON.stringify(dpopJwk),
        par.dpopNonce,
        meta.issuer,
        targetPds,
        meta.token_endpoint,
        meta.revocation_endpoint,
        opts.returnTo,
        opts.hops ?? 0,
        nowIso,
        expiresIso,
      )
      .run();
    await pruneExpired(db, nowIso);

    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("request_uri", par.body.request_uri);

    const headers = new Headers({
      Location: authUrl.toString(),
      "Cache-Control": "no-store",
    });
    headers.append(
      "Set-Cookie",
      formatCookie(nonceCookieName(secure), addNonce(opts.existingNonceCookie, nonce), NONCE_COOKIE_TTL_SECONDS, secure),
    );
    return new Response(null, { status: 303, headers });
  } catch (err) {
    console.warn("[techne] signin start failed:", err instanceof Error ? err.message : "error");
    return redirectLoginError(origin, "techne", opts.returnTo);
  }
}

async function handleSignIn(request: Request, env: TechneOAuthEnv, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return jsonResponse({ error: "MethodNotAllowed" }, 405);
  }
  let returnToRaw: string | null = null;
  let prompt: string | null = null;
  let hint: string | null = null;

  if (request.method === "POST") {
    const refused = crossSiteRefusal(request, url);
    if (refused) return refused;
    const ct = request.headers.get("Content-Type") ?? "";
    if (ct.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(await request.text());
      returnToRaw = form.get("returnTo");
      prompt = form.get("prompt") === "create" || form.get("signup") === "1" ? "create" : null;
      hint = form.get("handle") || form.get("login_hint");
    } else if (ct.includes("multipart/form-data")) {
      const form = await request.formData();
      returnToRaw = typeof form.get("returnTo") === "string" ? String(form.get("returnTo")) : null;
      prompt =
        form.get("prompt") === "create" || form.get("signup") === "1"
          ? "create"
          : null;
      hint = typeof form.get("handle") === "string" ? String(form.get("handle")) : typeof form.get("login_hint") === "string" ? String(form.get("login_hint")) : null;
    } else if (ct.includes("application/json")) {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      returnToRaw = typeof body.returnTo === "string" ? body.returnTo : null;
      prompt = body.prompt === "create" ? "create" : null;
      hint = typeof body.handle === "string" ? body.handle : typeof body.login_hint === "string" ? body.login_hint : null;
    }
  } else {
    returnToRaw = url.searchParams.get("returnTo");
    prompt = url.searchParams.get("prompt") === "create" ? "create" : null;
    hint = url.searchParams.get("handle") || url.searchParams.get("login_hint");
  }

  const origin = publicOrigin(env, url);
  // The callback (and so the nonce cookie check) lives on the public origin. A sign-in started on
  // www. or workers.dev would set its nonce cookie on the wrong host and fail as CSRF, so hop to
  // the public origin first; the 303 turns a POST into a GET carrying the same choices.
  // Dev and e2e (a loopback public origin) are left alone: wrangler dev rewrites the request URL to
  // the production route, so there the two never match and nothing needs the hop.
  if (url.origin !== origin && !LOOPBACK_RE.test(origin)) {
    const hop = new URL("/techne/signin", origin);
    hop.searchParams.set("returnTo", safeReturnTo(returnToRaw));
    if (prompt) hop.searchParams.set("prompt", prompt);
    if (hint?.trim()) hop.searchParams.set("handle", hint.trim());
    return new Response(null, { status: 303, headers: { Location: hop.toString(), "Cache-Control": "no-store" } });
  }
  const secure = origin.startsWith("https://");
  const existingNonceCookie = readCookie(request.headers.get("Cookie"), nonceCookieName(secure));
  return startAuthorization(env, url, {
    returnTo: safeReturnTo(returnToRaw),
    prompt,
    hint,
    existingNonceCookie,
  });
}

async function revokeAtEndpoint(
  env: TechneOAuthEnv,
  revocationEndpoint: string | null,
  token: string,
  dpopJwk: JsonWebKey,
  dpopNonce: string | null,
  issuer: string,
  origin: string,
): Promise<void> {
  if (!revocationEndpoint || !isAllowedUpstreamUrl(revocationEndpoint, env)) return;
  const clientId = `${origin}/techne/client-metadata.json`;
  const params = new URLSearchParams({ token, client_id: clientId });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      dpopFormPost(revocationEndpoint, params, dpopJwk, dpopNonce, env, issuer, clientId).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REVOKE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function fetchPdsGetSession(
  pdsUrl: string,
  accessToken: string,
  dpopJwk: JsonWebKey,
  dpopNonce: string | null,
  env: TechneOAuthEnv,
): Promise<{ handle: string | null; email: string | null; emailConfirmed: boolean; dpopNonce: string | null }> {
  const endpoint = `${pdsUrl}/xrpc/com.atproto.server.getSession`;
  if (!isAllowedUpstreamUrl(endpoint, env)) return { handle: null, email: null, emailConfirmed: false, dpopNonce };
  let nonce = dpopNonce;

  const call = async () => {
    const dpop = await makeDpopProof(dpopJwk, "GET", endpoint, { nonce, accessToken });
    const res = await fetch(endpoint, {
      headers: { Accept: "application/json", Authorization: `DPoP ${accessToken}`, DPoP: dpop },
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) throw new Error("unexpected redirect from PDS getSession");
    const nextNonce = res.headers.get("dpop-nonce") || nonce;
    return { res, nextNonce };
  };

  try {
    let { res, nextNonce } = await call();
    if (res.status === 401 && res.headers.get("www-authenticate")?.includes("use_dpop_nonce") && nextNonce && nextNonce !== nonce) {
      nonce = nextNonce;
      ({ res, nextNonce } = await call());
    }
    if (!res.ok) return { handle: null, email: null, emailConfirmed: false, dpopNonce: nextNonce };
    const data = (await res.json()) as { handle?: unknown; email?: unknown; emailConfirmed?: unknown };
    const handle = typeof data.handle === "string" && data.handle.trim() ? data.handle.trim().toLowerCase() : null;
    const email = typeof data.email === "string" && data.email.includes("@") ? data.email.trim().toLowerCase() : null;
    return { handle, email, emailConfirmed: data.emailConfirmed === true, dpopNonce: nextNonce };
  } catch {
    return { handle: null, email: null, emailConfirmed: false, dpopNonce: nonce };
  }
}

async function maybeAutoMemberOnCallback(env: TechneOAuthEnv, did: string, handle: string | null, email: string | null, emailConfirmed: boolean): Promise<void> {
  if (env.AUTO_MEMBER_ON_SIGNIN?.trim() !== "true" || !email || !emailConfirmed || !env.cohere) return;
  try {
    const row = await env.cohere
      .prepare(
        `SELECT 1 AS found FROM people p
         JOIN submissions s ON s.person_id = p.id AND s.form_slug = 'register-2026'
         WHERE p.email = ?1 LIMIT 1`,
      )
      .bind(email)
      .first<{ found: number }>();
    if (!row?.found) return;
    const { autoMember } = await import("./registration");
    await autoMember(env as never, did, handle);
  } catch {
    // Non-fatal: registration tables may not exist in isolated OAuth tests.
  }
}

async function handleCallback(request: Request, env: TechneOAuthEnv, url: URL): Promise<Response> {
  const db = env.cohere;
  const origin = publicOrigin(env, request.url ? new URL(request.url) : url);
  const secure = origin.startsWith("https://");
  if (!db) return redirectLoginError(origin, "techne");

  const stateParam = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const iss = (url.searchParams.get("iss") ?? "").replace(/\/+$/, "");
  const oauthError = url.searchParams.get("error");
  const loginHint = url.searchParams.get("login_hint");

  const rawNonceCookie = readCookie(request.headers.get("Cookie"), nonceCookieName(secure));
  const browserNonces = parseNonces(rawNonceCookie);

  if (!stateParam) return redirectLoginError(origin, "techne");

  // Atomic single-use state consumption so a callback URL can never be replayed.
  const nowIso = new Date().toISOString();
  const consumed = await db
    .prepare(
      `DELETE FROM techne_oauth_states
       WHERE state = ?1 AND expires_at > ?2
       RETURNING state, nonce, code_verifier, dpop_jwk, dpop_nonce, issuer, pds_url, token_endpoint, revocation_endpoint, return_to, hops, expires_at`,
    )
    .bind(stateParam, nowIso)
    .first<OAuthStateRow>();

  if (!consumed) return redirectLoginError(origin, "expired");

  // Browser nonce must match (login CSRF guard). Do NOT revoke any existing account session.
  if (!browserNonces.includes(consumed.nonce)) {
    return redirectLoginError(origin, "csrf", consumed.return_to);
  }

  // ePDS hand-back: account lives on another PDS, restart sign-in there (max 2 hops).
  if (
    oauthError === "login_required" &&
    loginHint &&
    (PLC_DID_RE.test(loginHint.trim()) || HANDLE_SYNTAX.test(loginHint.trim())) &&
    consumed.hops < MAX_HANDBACKS
  ) {
    return startAuthorization(env, url, {
      returnTo: consumed.return_to,
      hint: loginHint.trim(),
      existingNonceCookie: rawNonceCookie,
      reuseNonce: consumed.nonce,
      hops: consumed.hops + 1,
    });
  }

  if (oauthError) {
    return redirectLoginError(origin, oauthError === "access_denied" ? "cancelled" : "techne", consumed.return_to);
  }

  // RFC 9207 mix-up check: iss param must match the authorization server we started with.
  if (!code || !iss || iss !== consumed.issuer) {
    return redirectLoginError(origin, "techne", consumed.return_to);
  }

  let dpopJwk: JsonWebKey;
  try {
    dpopJwk = JSON.parse(consumed.dpop_jwk) as JsonWebKey;
  } catch {
    return redirectLoginError(origin, "techne", consumed.return_to);
  }

  const clientId = `${origin}/techne/client-metadata.json`;
  const redirectUri = `${origin}/techne/callback`;
  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: consumed.code_verifier,
    client_id: clientId,
  });

  let tokenRes: { res: Response; body: Record<string, unknown>; dpopNonce: string | null };
  try {
    tokenRes = await dpopFormPost(
      consumed.token_endpoint,
      tokenParams,
      dpopJwk,
      consumed.dpop_nonce,
      env,
      consumed.issuer,
      clientId,
    );
  } catch (err) {
    console.warn("[techne] token exchange failed:", err instanceof Error ? err.message : "error");
    return redirectLoginError(origin, "techne", consumed.return_to);
  }

  const accessToken = typeof tokenRes.body.access_token === "string" ? tokenRes.body.access_token : "";
  const refreshToken = typeof tokenRes.body.refresh_token === "string" ? tokenRes.body.refresh_token : null;
  const did = typeof tokenRes.body.sub === "string" ? tokenRes.body.sub : "";
  const scope = typeof tokenRes.body.scope === "string" ? tokenRes.body.scope : null;
  const expiresIn = typeof tokenRes.body.expires_in === "number" ? tokenRes.body.expires_in : 3600;

  if (!tokenRes.res.ok || !accessToken || !PLC_DID_RE.test(did)) {
    console.warn("[techne] token response rejected:", tokenRes.res.status, tokenRes.body.error ?? "");
    return redirectLoginError(origin, "techne", consumed.return_to);
  }

  // Full issuer pinning: DID doc (PLC) → #atproto_pds → protected-resource → auth-server → issuer === consumed.issuer.
  let verifiedPds: string;
  let docHandle: string | null;
  try {
    const resolved = await resolveDidDocument(did, env);
    verifiedPds = resolved.pds;
    docHandle = resolved.handle;
    const verifiedMeta = await discoverAuthServer(verifiedPds, env);
    if (verifiedMeta.issuer !== consumed.issuer) {
      throw new Error(`issuer mismatch: ${verifiedMeta.issuer} !== ${consumed.issuer}`);
    }
  } catch (err) {
    console.warn("[techne] issuer verification failed:", err instanceof Error ? err.message : "error");
    await revokeAtEndpoint(env, consumed.revocation_endpoint, refreshToken ?? accessToken, dpopJwk, tokenRes.dpopNonce, consumed.issuer, origin);
    return redirectLoginError(origin, "techne", consumed.return_to);
  }

  // Read account email + authoritative handle from user's own PDS.
  const pdsInfo = await fetchPdsGetSession(verifiedPds, accessToken, dpopJwk, tokenRes.dpopNonce, env);
  const handle = pdsInfo.handle ?? docHandle;
  const homeAccount = new URL(verifiedPds).origin === new URL(homePdsUrl(env)).origin;
  // Only trust emailConfirmed from our home PDS (pds.techne.town); third-party PDSes can claim anything.
  const emailConfirmed = homeAccount && pdsInfo.emailConfirmed;
  const email = homeAccount ? pdsInfo.email : null;

  // A new sign-in replaces this DID's grant for every browser (one OAuth row per DID), so the old grant
  // is revoked upstream rather than left live where COhere no longer holds it.
  const prior = await loadOAuthSession(db, did).catch(() => null);
  if (prior && (prior.refresh_token ?? prior.access_token) !== (refreshToken ?? accessToken)) {
    try {
      await revokeAtEndpoint(
        env,
        prior.revocation_endpoint,
        prior.refresh_token ?? prior.access_token,
        JSON.parse(prior.dpop_jwk) as JsonWebKey,
        prior.dpop_nonce,
        prior.issuer,
        origin,
      );
    } catch {
      // Best effort: the new grant still replaces it locally.
    }
  }

  const updatedAt = new Date().toISOString();
  const accessExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO techne_oauth_sessions
       (did, pds_url, issuer, token_endpoint, revocation_endpoint, access_token, refresh_token, expires_at, dpop_jwk, dpop_nonce, scope, handle, email, email_confirmed, home_account, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
       ON CONFLICT(did) DO UPDATE SET
         pds_url = excluded.pds_url,
         issuer = excluded.issuer,
         token_endpoint = excluded.token_endpoint,
         revocation_endpoint = excluded.revocation_endpoint,
         access_token = excluded.access_token,
         refresh_token = excluded.refresh_token,
         expires_at = excluded.expires_at,
         dpop_jwk = excluded.dpop_jwk,
         dpop_nonce = excluded.dpop_nonce,
         scope = excluded.scope,
         handle = excluded.handle,
         email = excluded.email,
         email_confirmed = excluded.email_confirmed,
         home_account = excluded.home_account,
         refresh_lock_until = NULL,
         updated_at = excluded.updated_at`,
    )
    .bind(
      did,
      verifiedPds,
      consumed.issuer,
      consumed.token_endpoint,
      consumed.revocation_endpoint,
      accessToken,
      refreshToken,
      accessExpiresAt,
      consumed.dpop_jwk,
      pdsInfo.dpopNonce,
      scope,
      handle,
      email,
      emailConfirmed ? 1 : 0,
      homeAccount ? 1 : 0,
      updatedAt,
    )
    .run();

  // Replace any prior web session in this browser so sign-out counts stay accurate.
  const priorSid = readRawSessionCookie(request);
  const newSid = randomBase64url(32);
  const newSidHash = await sha256Hex(newSid);
  const webExpiresAt = new Date(Date.now() + WEB_SESSION_TTL_SECONDS * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO techne_web_sessions (id_hash, did, handle, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
    .bind(newSidHash, did, handle, updatedAt, webExpiresAt)
    .run();
  if (priorSid) {
    const priorHash = await sha256Hex(priorSid);
    await db.prepare("DELETE FROM techne_web_sessions WHERE id_hash = ?1").bind(priorHash).run().catch(() => {});
    if (env.COHERE_AUTH) await env.COHERE_AUTH.delete(`orgsess:${priorHash}`).catch(() => {});
  }

  await maybeAutoMemberOnCallback(env, did, handle, email, emailConfirmed);

  const destination = new URL(safeReturnTo(consumed.return_to), origin);
  const headers = new Headers({
    Location: destination.toString(),
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", formatCookie(sessionCookieName(secure), newSid, WEB_SESSION_TTL_SECONDS, secure));
  const remainingNonces = removeNonce(rawNonceCookie, consumed.nonce);
  headers.append(
    "Set-Cookie",
    formatCookie(nonceCookieName(secure), remainingNonces, remainingNonces ? NONCE_COOKIE_TTL_SECONDS : 0, secure),
  );
  return new Response(null, { status: 303, headers });
}

// ------------------------------------------------------------------ session read & sign-out

export async function readTechneSession(request: Request, env: TechneOAuthEnv): Promise<TechneSession | null> {
  if (!env.cohere) return null;
  const rawSid = readRawSessionCookie(request);
  if (!rawSid) return null;
  const idHash = await sha256Hex(rawSid);
  const nowIso = new Date().toISOString();
  try {
    const row = await env.cohere
      .prepare(
        `SELECT w.did, COALESCE(o.handle, w.handle) AS handle, o.email, o.email_confirmed, o.home_account
         FROM techne_web_sessions w
         JOIN techne_oauth_sessions o ON o.did = w.did
         WHERE w.id_hash = ?1 AND w.expires_at > ?2
         LIMIT 1`,
      )
      .bind(idHash, nowIso)
      .first<{
        did: string;
        handle: string | null;
        email: string | null;
        email_confirmed: number;
        home_account: number;
      }>();
    if (!row) return null;
    return {
      did: row.did,
      handle: row.handle ?? null,
      email: row.email ?? null,
      emailConfirmed: row.email_confirmed === 1 && row.home_account === 1,
      homeAccount: row.home_account === 1,
      sessionHash: idHash,
    };
  } catch (err) {
    if (isMissingTableError(err)) return null;
    console.warn("[techne] session lookup failed:", err instanceof Error ? err.message : "error");
    return null;
  }
}

export async function readTechneSessionEmail(request: Request, env: TechneOAuthEnv): Promise<string | null> {
  const session = await readTechneSession(request, env);
  if (!session) return null;
  if (session.email && session.emailConfirmed) return session.email;
  return null;
}

export async function signOutTechneSession(request: Request, env: TechneOAuthEnv, url: URL): Promise<Response> {
  if (request.method !== "POST") return jsonResponse({ error: "MethodNotAllowed" }, 405);
  const refused = crossSiteRefusal(request, url);
  if (refused) return refused;

  const secure = url.protocol === "https:";
  const origin = publicOrigin(env, url);
  const rawSid = readRawSessionCookie(request);
  const db = env.cohere;

  if (rawSid && db) {
    const idHash = await sha256Hex(rawSid);
    if (env.COHERE_AUTH) await env.COHERE_AUTH.delete(`orgsess:${idHash}`).catch(() => {});
    try {
      const deleted = await db
        .prepare("DELETE FROM techne_web_sessions WHERE id_hash = ?1 RETURNING did")
        .bind(idHash)
        .first<{ did: string }>();
      if (deleted?.did) {
        const nowIso = new Date().toISOString();
        const others = await db
          .prepare("SELECT COUNT(*) AS n FROM techne_web_sessions WHERE did = ?1 AND expires_at > ?2")
          .bind(deleted.did, nowIso)
          .first<{ n: number }>();
        if ((others?.n ?? 0) === 0) {
          const oauth = await db
            .prepare("SELECT * FROM techne_oauth_sessions WHERE did = ?1")
            .bind(deleted.did)
            .first<OAuthSessionRow>();
          if (oauth) {
            try {
              const dpopJwk = JSON.parse(oauth.dpop_jwk) as JsonWebKey;
              await revokeAtEndpoint(
                env,
                oauth.revocation_endpoint,
                oauth.refresh_token ?? oauth.access_token,
                dpopJwk,
                oauth.dpop_nonce,
                oauth.issuer,
                origin,
              );
            } catch {
              // Revocation is best-effort; still forget local row below.
            }
            await db.prepare("DELETE FROM techne_oauth_sessions WHERE did = ?1").bind(deleted.did).run().catch(() => {});
          }
        }
      }
    } catch (err) {
      if (!isMissingTableError(err)) {
        console.warn("[techne] signout cleanup failed:", err instanceof Error ? err.message : "error");
      }
    }
  }

  const headers = new Headers({ "Cache-Control": "no-store" });
  headers.append("Set-Cookie", formatCookie(sessionCookieName(secure), "", 0, secure));
  headers.append("Set-Cookie", formatCookie("__Host-cohere_techne", "", 0, true));

  const accept = request.headers.get("Accept") ?? "";
  const ct = request.headers.get("Content-Type") ?? "";
  if (url.pathname === "/xrpc/social.scenius.logout" || accept.includes("application/json") || ct.includes("application/json")) {
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }
  headers.set("Location", new URL("/", origin).toString());
  return new Response(null, { status: 303, headers });
}

// ------------------------------------------------------------------ single-flight refresh + PDS fetch

/** The stored row itself can't be used (no point retrying; a fresh sign-in replaces it). */
class UnusableSession extends Error {}
/** SyntaxError: the stored DPoP key no longer parses. */
const isUnusable = (err: unknown) => err instanceof SyntaxError || err instanceof UnusableSession;

// Only an explicit OAuth scope refusal counts: the PDS answers a missing `rpc:`/`repo:` scope with
// 403 ScopeMissingError (@atproto/oauth-scopes). A plain NotAuthorized/Forbidden is a real denial
// and must pass through untouched (never upgraded to the service token, never called a scope problem).
/** Upstream error codes that mean "this token lacks the scope", not "this token is dead". */
export const SCOPE_REFUSAL_CODES = new Set(["ScopeMissingError", "InsufficientScope", "InvalidScope", "insufficient_scope"]);

export type PdsSessionFetchFailureReason = "session_gone" | "unavailable";

export type PdsSessionFetchResult =
  | { ok: true; response: Response }
  | { ok: false; reason: PdsSessionFetchFailureReason };

type RefreshResult =
  | { ok: true; session: OAuthSessionRow }
  | { ok: false; reason: PdsSessionFetchFailureReason };

const refreshInFlight = new Map<string, Promise<RefreshResult>>();

async function loadOAuthSession(db: D1Database, did: string): Promise<OAuthSessionRow | null> {
  try {
    return await db.prepare("SELECT * FROM techne_oauth_sessions WHERE did = ?1").bind(did).first<OAuthSessionRow>();
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

const REFRESH_LOCK_MS = 12_000;
// The claim holder's token calls (nonce retry included) must finish this long before its lock lapses,
// so a second isolate can never claim and spend the same refresh token.
const REFRESH_CALL_BUDGET_MS = REFRESH_LOCK_MS - 2_000;
// Cap waiter hang time when a claim-holding isolate stalls or dies; callers see "unavailable", never "sign in again".
const REFRESH_WAIT_MS = 8_000;
const REFRESH_POLL_MS = 200;

function isAccessTokenUnexpired(row: OAuthSessionRow, leewayMs = 0): boolean {
  if (!row.expires_at) return true;
  const expiresMs = Date.parse(row.expires_at);
  return Number.isFinite(expiresMs) && expiresMs > Date.now() + leewayMs;
}

/**
 * Wait for the isolate holding the refresh claim to finish. Its success shows as a fresh access
 * token (even if the refresh token stayed the same or became NULL via re-sign-in) or a rotated
 * refresh token; a deleted row means the grant is gone; a released lock or timeout is transient.
 */
async function awaitOtherRefresh(db: D1Database, did: string, spent: OAuthSessionRow): Promise<RefreshResult> {
  const deadline = Date.now() + REFRESH_WAIT_MS;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(REFRESH_POLL_MS, Math.max(1, remaining))));
    let row: OAuthSessionRow | null;
    try {
      row = await loadOAuthSession(db, did);
    } catch {
      // Transient D1 read error: retry on the next tick instead of immediately failing the wait.
      continue;
    }
    if (!row) return { ok: false, reason: "session_gone" };
    if (row.access_token !== spent.access_token && isAccessTokenUnexpired(row)) {
      return { ok: true, session: row };
    }
    if (row.refresh_token && row.refresh_token !== spent.refresh_token) {
      return { ok: true, session: row };
    }
    if (!row.refresh_lock_until) {
      return { ok: false, reason: row.refresh_token ? "unavailable" : "session_gone" };
    }
    // The holder died with the lock held and it has now lapsed: stop waiting; the next request claims it.
    if (Date.parse(row.refresh_lock_until) <= Date.now()) return { ok: false, reason: "unavailable" };
  }
  return { ok: false, reason: "unavailable" };
}

/**
 * Refresh a session's tokens. One isolate at a time: a D1 claim on (did, refresh_token) decides who
 * spends the refresh token; everyone else waits for the winner's write. The session is forgotten only
 * when the token endpoint says the grant is dead (invalid_grant) to the claim holder.
 */
async function refreshOAuthSession(env: TechneOAuthEnv, session: OAuthSessionRow, origin: string): Promise<RefreshResult> {
  const existing = refreshInFlight.get(session.did);
  if (existing) return existing;

  const work = (async (): Promise<RefreshResult> => {
    const db = env.cohere;
    if (!db) return { ok: false, reason: "unavailable" };
    // Re-read in case another worker isolate already rotated the token or a re-sign-in replaced the row.
    let latest: OAuthSessionRow | null;
    try {
      latest = await loadOAuthSession(db, session.did);
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (!latest) return { ok: false, reason: "session_gone" };
    // Check whether a fresh access_token already replaced `session.access_token` BEFORE giving up on
    // `!latest.refresh_token` (a concurrent re-sign-in may omit refresh_token).
    if (latest.access_token !== session.access_token && isAccessTokenUnexpired(latest, REFRESH_LEEWAY_MS)) {
      return { ok: true, session: latest };
    }
    if (!latest.refresh_token) return { ok: false, reason: "session_gone" };
    const spent = latest.refresh_token;

    const nowMs = Date.now();
    let claim: D1Result<Record<string, unknown>>;
    try {
      claim = await db
        .prepare(
          `UPDATE techne_oauth_sessions SET refresh_lock_until = ?3
           WHERE did = ?1 AND refresh_token = ?2 AND (refresh_lock_until IS NULL OR refresh_lock_until <= ?4)`,
        )
        .bind(session.did, spent, new Date(nowMs + REFRESH_LOCK_MS).toISOString(), new Date(nowMs).toISOString())
        .run();
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (!claim.meta?.changes) return awaitOtherRefresh(db, session.did, latest);

    const release = () =>
      db
        .prepare("UPDATE techne_oauth_sessions SET refresh_lock_until = NULL WHERE did = ?1 AND refresh_token = ?2")
        .bind(session.did, spent)
        .run()
        .catch(() => {});

    let dpopJwk: JsonWebKey;
    try {
      dpopJwk = JSON.parse(latest.dpop_jwk) as JsonWebKey;
    } catch {
      await release();
      return { ok: false, reason: "session_gone" };
    }
    const clientId = `${origin}/techne/client-metadata.json`;
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: spent,
      client_id: clientId,
    });
    let refreshed: Awaited<ReturnType<typeof dpopFormPost>>;
    try {
      refreshed = await dpopFormPost(
        latest.token_endpoint,
        params,
        dpopJwk,
        latest.dpop_nonce,
        env,
        latest.issuer,
        clientId,
        nowMs + REFRESH_CALL_BUDGET_MS,
      );
    } catch {
      await release();
      return { ok: false, reason: "unavailable" };
    }
    if (!refreshed.res.ok || typeof refreshed.body.access_token !== "string") {
      if (refreshed.body.error === "invalid_grant") {
        // The grant is dead (revoked or expired): forget it, but only if nobody replaced it meanwhile.
        let gone: { did: string } | null = null;
        try {
          gone = await db
            .prepare("DELETE FROM techne_oauth_sessions WHERE did = ?1 AND refresh_token = ?2 RETURNING did")
            .bind(session.did, spent)
            .first<{ did: string }>();
        } catch {
          await release();
          return { ok: false, reason: "unavailable" };
        }
        if (gone) {
          await db.prepare("DELETE FROM techne_web_sessions WHERE did = ?1").bind(session.did).run().catch(() => {});
          return { ok: false, reason: "session_gone" };
        }
        // A fresh sign-in replaced the row while we refreshed: its tokens may be good (even without a refresh_token).
        let replaced: OAuthSessionRow | null;
        try {
          replaced = await loadOAuthSession(db, session.did);
        } catch {
          return { ok: false, reason: "unavailable" };
        }
        if (!replaced) return { ok: false, reason: "session_gone" };
        if (
          (replaced.access_token !== latest.access_token && isAccessTokenUnexpired(replaced)) ||
          (replaced.refresh_token && replaced.refresh_token !== spent)
        ) {
          return { ok: true, session: replaced };
        }
        return { ok: false, reason: "session_gone" };
      } else {
        await release();
      }
      return { ok: false, reason: "unavailable" };
    }

    const nextAccess = refreshed.body.access_token;
    const nextRefresh = typeof refreshed.body.refresh_token === "string" ? refreshed.body.refresh_token : spent;
    const expiresIn = typeof refreshed.body.expires_in === "number" ? refreshed.body.expires_in : 3600;
    const nextExpires = new Date(Date.now() + expiresIn * 1000).toISOString();
    const updatedAt = new Date().toISOString();
    // Only overwrite the row we refreshed from; a concurrent sign-in that replaced it wins.
    await db
      .prepare(
        `UPDATE techne_oauth_sessions
         SET access_token = ?2, refresh_token = ?3, expires_at = ?4, dpop_nonce = ?5, updated_at = ?6, refresh_lock_until = NULL
         WHERE did = ?1 AND refresh_token = ?7`,
      )
      .bind(session.did, nextAccess, nextRefresh, nextExpires, refreshed.dpopNonce, updatedAt, spent)
      .run()
      .catch(async (err: unknown) => {
        // This request can still use the new tokens, but the row keeps the spent refresh token: the
        // next refresh will get invalid_grant and sign the person out. Leave a trace and free the lock.
        console.warn("[techne] storing refreshed tokens failed:", err instanceof Error ? err.message : "error");
        await release();
      });

    return {
      ok: true,
      session: {
        ...latest,
        access_token: nextAccess,
        refresh_token: nextRefresh,
        expires_at: nextExpires,
        dpop_nonce: refreshed.dpopNonce,
        refresh_lock_until: null,
      },
    };
  })();

  refreshInFlight.set(session.did, work);
  try {
    return await work;
  } finally {
    refreshInFlight.delete(session.did);
  }
}

export async function pdsSessionFetch(
  env: TechneOAuthEnv,
  did: string,
  method: "GET" | "POST",
  pathAndQuery: string,
  opts: {
    body?: BodyInit | null;
    contentType?: string;
    proxy?: string;
    origin?: string;
  } = {},
): Promise<PdsSessionFetchResult> {
  const db = env.cohere;
  if (!db) return { ok: false, reason: "unavailable" };
  let session: OAuthSessionRow | null;
  try {
    session = await loadOAuthSession(db, did);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (!session) return { ok: false, reason: "session_gone" };

  const origin = (opts.origin || env.PUBLIC_BASE_URL || "https://cohereboulder.org").replace(/\/+$/, "");

  const suffix = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  // Don't spend a refresh token on a PDS we won't call; a fresh sign-in replaces the row.
  if (!isAllowedUpstreamUrl(`${session.pds_url}${suffix}`, env)) return { ok: false, reason: "session_gone" };

  // Proactively refresh if expiring soon. One refresh per request: a second could spend a refresh
  // token whose successor we failed to store.
  let refreshedHere = false;
  if (session.expires_at && Date.parse(session.expires_at) <= Date.now() + REFRESH_LEEWAY_MS && session.refresh_token) {
    const refreshed = await refreshOAuthSession(env, session, origin);
    if (!refreshed.ok) return refreshed;
    session = refreshed.session;
    refreshedHere = true;
  }

  const runOnce = async (s: OAuthSessionRow, nonce: string | null) => {
    const endpoint = `${s.pds_url}${suffix}`;
    // A stored PDS we may no longer call can't be fixed by waiting; a fresh sign-in replaces the row.
    if (!isAllowedUpstreamUrl(endpoint, env)) throw new UnusableSession("disallowed upstream url");
    const dpopJwk = JSON.parse(s.dpop_jwk) as JsonWebKey;
    const dpop = await makeDpopProof(dpopJwk, method, endpoint, { nonce, accessToken: s.access_token });
    const headers = new Headers({
      Accept: "application/json",
      Authorization: `DPoP ${s.access_token}`,
      DPoP: dpop,
    });
    if (opts.contentType) headers.set("Content-Type", opts.contentType);
    if (opts.proxy) headers.set("atproto-proxy", opts.proxy);
    const res = await fetch(endpoint, {
      method,
      headers,
      body: method === "POST" ? opts.body : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const nextNonce = res.headers.get("dpop-nonce") || nonce;
    if (nextNonce && nextNonce !== s.dpop_nonce) {
      await db
        .prepare("UPDATE techne_oauth_sessions SET dpop_nonce = ?2 WHERE did = ?1")
        .bind(s.did, nextNonce)
        .run()
        .catch(() => {});
    }
    return { res, nextNonce };
  };

  // One request, retried once if the resource server rotated its DPoP nonce.
  const runWithNonceRetry = async (s: OAuthSessionRow): Promise<Response> => {
    const first = await runOnce(s, s.dpop_nonce);
    if (
      first.res.status === 401 &&
      first.res.headers.get("www-authenticate")?.includes("use_dpop_nonce") &&
      first.nextNonce &&
      first.nextNonce !== s.dpop_nonce
    ) {
      return (await runOnce(s, first.nextNonce)).res;
    }
    return first.res;
  };

  let res: Response;
  try {
    res = await runWithNonceRetry(session);
  } catch (err) {
    if (isUnusable(err)) return { ok: false, reason: "session_gone" }; // unreadable DPoP key or disallowed PDS
    return { ok: false, reason: "unavailable" };
  }

  // A scope refusal is not an expired token: hand it back untouched so the caller can decide (the
  // event-write path falls back to the site's service token).
  if (res.status === 401) {
    const err = (await res.clone().json().catch(() => ({}))) as { error?: unknown };
    if (typeof err.error === "string" && SCOPE_REFUSAL_CODES.has(err.error)) return { ok: true, response: res };
  }

  // Retry once after refreshing an expired access token or picking up a concurrent re-sign-in.
  if (res.status === 401 && !refreshedHere) {
    if (session.refresh_token) {
      const refreshed = await refreshOAuthSession(env, session, origin);
      if (!refreshed.ok) return refreshed;
      try {
        res = await runWithNonceRetry(refreshed.session);
      } catch (err) {
        if (isUnusable(err)) return { ok: false, reason: "session_gone" };
        return { ok: false, reason: "unavailable" };
      }
    } else {
      let latest: OAuthSessionRow | null;
      try {
        latest = await loadOAuthSession(db, did);
      } catch {
        return { ok: false, reason: "unavailable" };
      }
      if (latest && latest.access_token !== session.access_token && isAccessTokenUnexpired(latest)) {
        try {
          res = await runWithNonceRetry(latest);
        } catch (err) {
          if (isUnusable(err)) return { ok: false, reason: "session_gone" };
          return { ok: false, reason: "unavailable" };
        }
      } else if (latest?.refresh_token) {
        const refreshed = await refreshOAuthSession(env, latest, origin);
        if (!refreshed.ok) return refreshed;
        try {
          res = await runWithNonceRetry(refreshed.session);
        } catch (err) {
          if (isUnusable(err)) return { ok: false, reason: "session_gone" };
          return { ok: false, reason: "unavailable" };
        }
      }
    }
  }

  return { ok: true, response: res };
}

// ------------------------------------------------------------------ router

/** Handles /techne/* routes. Returns null for any other path. */
export async function handleTechneOAuth(
  request: Request,
  env: TechneOAuthEnv,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/techne/")) return null;
  if (!isTechneEnabled(env)) return jsonResponse({ error: "NotFound" }, 404);

  const origin = publicOrigin(env, url);

  if (path === "/techne/client-metadata.json") {
    if (request.method !== "GET" && request.method !== "HEAD") return jsonResponse({ error: "MethodNotAllowed" }, 405);
    const doc = await clientMetadataDoc(env, origin);
    const body = request.method === "HEAD" ? null : JSON.stringify(doc);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  if (path === "/techne/jwks.json") {
    if (request.method !== "GET" && request.method !== "HEAD") return jsonResponse({ error: "MethodNotAllowed" }, 405);
    const key = parseClientKey(env);
    if (!key) return jsonResponse({ error: "NotFound" }, 404);
    const body = request.method === "HEAD" ? null : JSON.stringify({ keys: [key.publicJwk] });
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  if (path === "/techne/signin") return handleSignIn(request, env, url);
  if (path === "/techne/callback") return handleCallback(request, env, url);
  if (path === "/techne/signout") return signOutTechneSession(request, env, url);

  return jsonResponse({ error: "NotFound" }, 404);
}
