import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testD1, testKV } from "./test-d1";
import {
  clientMetadataDoc,
  handleTechneOAuth,
  pdsSessionFetch,
  readTechneSession,
  readTechneSessionEmail,
  signOutTechneSession,
  tidyDidDoc,
  type TechneOAuthEnv,
} from "./techne-oauth";

const ORIGIN = "https://cohereboulder.org";
const PDS = "https://pds.techne.town";
const AUTH_ENDPOINT = "https://auth.pds.techne.town/oauth/authorize";
const PLC = "https://plc.directory";
const DID = "did:plc:alice1234567890abcdef";
const HANDLE = "alice.techne.town";

async function makePrivateJwk(kid = "test-kid-1"): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return JSON.stringify({ ...jwk, kid, alg: "ES256", use: "sig" });
}

function decodeJwtPart(token: string, index: 0 | 1): Record<string, unknown> {
  const part = token.split(".")[index];
  const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";")[0];
}

function createMockPds() {
  const seen = {
    parCalls: 0,
    tokenCalls: 0,
    revokeCalls: 0,
    getSessionCalls: 0,
    lastParBody: null as URLSearchParams | null,
    lastParDpop: null as string | null,
    lastTokenBody: null as URLSearchParams | null,
    lastTokenDpop: null as string | null,
    lastResourceAuth: null as string | null,
    lastResourceDpop: null as string | null,
    requireDpopNonceOnce: true,
    didDocIssuer: PDS,
    didDocPds: PDS,
    email: "alice@example.org",
    emailConfirmed: true,
    accessToken: "at-initial-1",
    refreshToken: "rt-initial-1" as string | null,
    refreshCount: 0,
    expiresIn: 3600,
    setMembershipCalls: [] as unknown[],
    /** Runs before a refresh_token grant is answered; a Response it returns is the answer. */
    refreshHook: null as null | (() => Promise<Response | undefined>),
  };

  let parNonceIssued = false;
  let tokenNonceIssued = false;

  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: url.origin,
        authorization_servers: [url.origin === PDS ? PDS : seen.didDocIssuer],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const issuer = url.origin === PDS ? PDS : seen.didDocIssuer;
      return Response.json({
        issuer,
        authorization_endpoint: AUTH_ENDPOINT,
        token_endpoint: `${issuer}/oauth/token`,
        pushed_authorization_request_endpoint: `${issuer}/oauth/par`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        require_pushed_authorization_requests: true,
        dpop_signing_alg_values_supported: ["ES256"],
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      });
    }
    if (url.origin === PLC && url.pathname === `/${DID}`) {
      return Response.json({
        id: DID,
        // Includes Techne's linked-account AT URI that broke stock parsers!
        alsoKnownAs: [`at://${HANDLE}`, "at://did:plc:linkedotheraccount"],
        service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: seen.didDocPds }],
      });
    }
    if (url.pathname === "/xrpc/com.atproto.identity.resolveHandle") {
      const handle = url.searchParams.get("handle");
      if (handle === "bob.other.pds") return Response.json({ did: "did:plc:bobother123456789" });
      return Response.json({ did: DID });
    }
    if (url.pathname === "/oauth/par") {
      seen.parCalls += 1;
      const dpop = headers.get("dpop");
      seen.lastParDpop = dpop;
      if (seen.requireDpopNonceOnce && !parNonceIssued) {
        parNonceIssued = true;
        return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
          status: 400,
          headers: { "Content-Type": "application/json", "DPoP-Nonce": "par-nonce-1" },
        });
      }
      seen.lastParBody = new URLSearchParams(String(init?.body ?? ""));
      return new Response(JSON.stringify({ request_uri: "urn:ietf:params:oauth:request_uri:par-req-1", expires_in: 60 }), {
        status: 201,
        headers: { "Content-Type": "application/json", "DPoP-Nonce": "par-nonce-2" },
      });
    }
    if (url.pathname === "/oauth/token") {
      seen.tokenCalls += 1;
      seen.lastTokenDpop = headers.get("dpop");
      if (seen.requireDpopNonceOnce && !tokenNonceIssued) {
        tokenNonceIssued = true;
        return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
          status: 400,
          headers: { "Content-Type": "application/json", "DPoP-Nonce": "tok-nonce-1" },
        });
      }
      const body = new URLSearchParams(String(init?.body ?? ""));
      seen.lastTokenBody = body;
      if (body.get("grant_type") === "refresh_token") {
        if (seen.refreshHook) {
          const answer = await seen.refreshHook();
          if (answer) return answer;
        }
        seen.refreshCount += 1;
        return new Response(
          JSON.stringify({
            access_token: `at-refreshed-${seen.refreshCount}`,
            refresh_token: `rt-refreshed-${seen.refreshCount}`,
            token_type: "DPoP",
            sub: DID,
            scope: "atproto transition:email",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json", "DPoP-Nonce": `tok-nonce-r${seen.refreshCount}` } },
        );
      }
      return new Response(
        JSON.stringify({
          access_token: seen.accessToken,
          ...(seen.refreshToken ? { refresh_token: seen.refreshToken } : {}),
          token_type: "DPoP",
          sub: DID,
          scope: "atproto transition:email repo:community.lexicon.calendar.rsvp",
          expires_in: seen.expiresIn,
        }),
        { status: 200, headers: { "Content-Type": "application/json", "DPoP-Nonce": "tok-nonce-2" } },
      );
    }
    if (url.pathname === "/oauth/revoke") {
      seen.revokeCalls += 1;
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/xrpc/com.atproto.server.getSession") {
      seen.getSessionCalls += 1;
      seen.lastResourceAuth = headers.get("authorization");
      seen.lastResourceDpop = headers.get("dpop");
      return Response.json({
        did: DID,
        handle: HANDLE,
        email: seen.email,
        emailConfirmed: seen.emailConfirmed,
      });
    }
    if (url.pathname === "/xrpc/com.atproto.repo.listRecords") {
      seen.lastResourceAuth = headers.get("authorization");
      seen.lastResourceDpop = headers.get("dpop");
      if (seen.lastResourceAuth === "DPoP at-expired") {
        return new Response(JSON.stringify({ error: "ExpiredToken" }), { status: 401 });
      }
      return Response.json({ records: [{ uri: `at://${DID}/community.lexicon.calendar.rsvp/3k1`, value: { status: "community.lexicon.calendar.rsvp#going" } }] });
    }
    if (url.pathname === "/xrpc/test.scopeRefused") {
      seen.lastResourceAuth = headers.get("authorization");
      return new Response(JSON.stringify({ error: "InsufficientScope" }), { status: 401 });
    }
    if (url.pathname === "/xrpc/social.scenius.getSceneMembers") {
      return Response.json({ members: [] });
    }
    if (url.pathname === "/xrpc/social.scenius.setMembership") {
      seen.setMembershipCalls.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  return { seen, fetchMock };
}

let db: ReturnType<typeof testD1>;
let kv: ReturnType<typeof testKV>;
let mock: ReturnType<typeof createMockPds>;

function makeEnv(overrides: Partial<TechneOAuthEnv> = {}): TechneOAuthEnv {
  return {
    cohere: db as unknown as D1Database,
    COHERE_AUTH: kv as unknown as KVNamespace,
    PUBLIC_BASE_URL: ORIGIN,
    REGENOS_LOGIN_ENABLED: "true",
    REGENOS_BASE_URL: "https://scenius.social",
    REGENOS_COLLECTIVE_DID: "did:plc:coherescene",
    REGENOS_SERVICE_TOKEN: "svc-tok",
    TECHNE_PDS_URL: PDS,
    TECHNE_PLC_URL: PLC,
    ...overrides,
  };
}

beforeEach(() => {
  db = testD1(["../migrations/0017_techne_oauth.sql"]);
  kv = testKV();
  mock = createMockPds();
  vi.stubGlobal("fetch", mock.fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("client metadata and JWKS", () => {
  it("serves public metadata (none) when TECHNE_OAUTH_PRIVATE_JWK is unset and 404 on jwks.json", async () => {
    const env = makeEnv();
    const res = (await handleTechneOAuth(new Request(`${ORIGIN}/techne/client-metadata.json`), env, new URL(`${ORIGIN}/techne/client-metadata.json`)))!;
    expect(res.status).toBe(200);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta.client_id).toBe(`${ORIGIN}/techne/client-metadata.json`);
    expect(meta.redirect_uris).toEqual([`${ORIGIN}/techne/callback`]);
    expect(meta.token_endpoint_auth_method).toBe("none");
    expect(meta.dpop_bound_access_tokens).toBe(true);
    expect(meta.jwks_uri).toBeUndefined();
    expect(String(meta.scope)).toContain("atproto");
    expect(String(meta.scope)).toContain("transition:email");
    expect(String(meta.scope)).toContain("repo:community.lexicon.calendar.rsvp");

    const jwksRes = (await handleTechneOAuth(new Request(`${ORIGIN}/techne/jwks.json`), env, new URL(`${ORIGIN}/techne/jwks.json`)))!;
    expect(jwksRes.status).toBe(404);
  });

  it("serves confidential private_key_jwt metadata and public-only JWKS when TECHNE_OAUTH_PRIVATE_JWK is set", async () => {
    const privateJwk = await makePrivateJwk("cohere-k1");
    const env = makeEnv({ TECHNE_OAUTH_PRIVATE_JWK: privateJwk });
    const meta = await clientMetadataDoc(env, ORIGIN);
    expect(meta.token_endpoint_auth_method).toBe("private_key_jwt");
    expect(meta.token_endpoint_auth_signing_alg).toBe("ES256");
    expect(meta.jwks_uri).toBe(`${ORIGIN}/techne/jwks.json`);

    const jwksRes = (await handleTechneOAuth(new Request(`${ORIGIN}/techne/jwks.json`), env, new URL(`${ORIGIN}/techne/jwks.json`)))!;
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as { keys: Record<string, unknown>[] };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0].kid).toBe("cohere-k1");
    expect(jwks.keys[0].d).toBeUndefined();
    expect(jwks.keys[0].x).toBeTypeOf("string");
    expect(jwks.keys[0].y).toBeTypeOf("string");
  });

  it("returns 404 for all /techne/* routes when REGENOS_LOGIN_ENABLED is false", async () => {
    const env = makeEnv({ REGENOS_LOGIN_ENABLED: "false" });
    for (const path of ["/techne/client-metadata.json", "/techne/signin", "/techne/callback"]) {
      const res = (await handleTechneOAuth(new Request(`${ORIGIN}${path}`), env, new URL(`${ORIGIN}${path}`)))!;
      expect(res.status).toBe(404);
    }
  });
});

describe("tidyDidDoc", () => {
  it("strips non-handle AT URIs (at://did:plc:...) while keeping handles and URLs", () => {
    const doc = tidyDidDoc({
      id: DID,
      alsoKnownAs: ["at://alice.techne.town", "at://did:plc:other", "https://example.org/alice"],
    });
    expect(doc.alsoKnownAs).toEqual(["at://alice.techne.town", "https://example.org/alice"]);
  });
});

describe("OAuth PAR + PKCE + DPoP + callback + issuer verification", () => {
  async function startSignIn(env: TechneOAuthEnv, body = "returnTo=%2Fboard", method: "POST" | "GET" = "POST") {
    const req =
      method === "POST"
        ? new Request(`${ORIGIN}/techne/signin`, {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Origin: ORIGIN,
              "Sec-Fetch-Site": "same-origin",
            },
            body,
          })
        : new Request(`${ORIGIN}/techne/signin?${body}`);
    const res = (await handleTechneOAuth(req, env, new URL(req.url)))!;
    const setCookies = res.headers.getSetCookie?.() ?? [res.headers.get("Set-Cookie") ?? ""];
    const nonceCookie = setCookies.map(cookiePair).find((c) => c.startsWith("__Host-cohere_oauth_start=")) ?? "";
    const state = mock.seen.lastParBody?.get("state") ?? "";
    return { res, nonceCookie, state };
  }

  it("runs PAR with PKCE S256, retries DPoP nonce, supports prompt=create, and blocks open redirects", async () => {
    const env = makeEnv();
    const { res } = await startSignIn(env, "returnTo=https%3A%2F%2Fevil.test&prompt=create");
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("Location")!);
    expect(location.origin).toBe(new URL(AUTH_ENDPOINT).origin);
    expect(location.searchParams.get("request_uri")).toBe("urn:ietf:params:oauth:request_uri:par-req-1");
    expect(mock.seen.parCalls).toBe(2); // initial + retry after use_dpop_nonce
    expect(mock.seen.lastParBody?.get("code_challenge_method")).toBe("S256");
    expect(mock.seen.lastParBody?.get("prompt")).toBe("create");

    // DPoP JWT header & claims
    const dpopHeader = decodeJwtPart(mock.seen.lastParDpop!, 0);
    const dpopPayload = decodeJwtPart(mock.seen.lastParDpop!, 1);
    expect(dpopHeader.typ).toBe("dpop+jwt");
    expect(dpopHeader.alg).toBe("ES256");
    expect(dpopPayload.nonce).toBe("par-nonce-1");
    expect(dpopPayload.htm).toBe("POST");

    // Unsafe returnTo was normalized to /events
    const row = await db.prepare("SELECT return_to FROM techne_oauth_states").first<{ return_to: string }>();
    expect(row?.return_to).toBe("/events");
  });

  it("hops a sign-in started on www. to the public origin, so the nonce cookie lands where the callback reads it", async () => {
    const env = makeEnv();
    const req = new Request("https://www.cohereboulder.org/techne/signin", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://www.cohereboulder.org", "Sec-Fetch-Site": "same-origin" },
      body: "returnTo=%2Fboard&prompt=create",
    });
    const res = (await handleTechneOAuth(req, env, new URL(req.url)))!;
    expect(res.status).toBe(303);
    const hop = new URL(res.headers.get("Location")!);
    expect(hop.origin).toBe(ORIGIN);
    expect(hop.pathname).toBe("/techne/signin");
    expect(hop.searchParams.get("returnTo")).toBe("/board");
    expect(hop.searchParams.get("prompt")).toBe("create");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(mock.seen.parCalls).toBe(0);
  });

  it("sends private_key_jwt client_assertion on PAR and token exchange when key is configured", async () => {
    const env = makeEnv({ TECHNE_OAUTH_PRIVATE_JWK: await makePrivateJwk("cohere-k2") });
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fadmin");
    expect(mock.seen.lastParBody?.get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    const parAssertion = decodeJwtPart(mock.seen.lastParBody!.get("client_assertion")!, 0);
    expect(parAssertion.kid).toBe("cohere-k2");

    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    const cbRes = (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    expect(cbRes.status).toBe(303);
    expect(cbRes.headers.get("Location")).toBe(`${ORIGIN}/admin`);
    expect(mock.seen.lastTokenBody?.get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
  });

  it("completes full callback, sets httpOnly session cookie, reads verified email, consumes state atomically, and signs out cleanly", async () => {
    const env = makeEnv();
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fboard");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    const cbRes = (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    expect(cbRes.status).toBe(303);
    expect(cbRes.headers.get("Location")).toBe(`${ORIGIN}/board`);

    const cookies = cbRes.headers.getSetCookie?.() ?? [];
    const sessionLine = cookies.find((c) => c.startsWith("__Host-cohere_techne="))!;
    expect(sessionLine).toContain("HttpOnly");
    expect(sessionLine).toContain("Secure");
    expect(sessionLine).toContain("SameSite=Lax");
    expect(sessionLine).toContain("Path=/");

    const sessionCookie = cookiePair(sessionLine);
    const authedReq = new Request(`${ORIGIN}/api/me`, { headers: { Cookie: sessionCookie } });
    const session = await readTechneSession(authedReq, env);
    expect(session).toMatchObject({ did: DID, handle: HANDLE, email: "alice@example.org", emailConfirmed: true });
    expect(await readTechneSessionEmail(authedReq, env)).toBe("alice@example.org");

    // Replaying the same callback state fails (atomic consumption)
    const replay = (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    expect(replay.status).toBe(303);
    expect(replay.headers.get("Location")).toContain("/login?error=");

    // Sign out clears session and revokes OAuth token when last browser signs out
    const signOutReq = new Request(`${ORIGIN}/techne/signout`, {
      method: "POST",
      headers: { Cookie: sessionCookie, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", Accept: "application/json" },
    });
    const outRes = await signOutTechneSession(signOutReq, env, new URL(signOutReq.url));
    expect(outRes.status).toBe(200);
    expect(mock.seen.revokeCalls).toBe(1);
    expect(await readTechneSession(authedReq, env)).toBeNull();
  });

  it("refuses callback with missing or mismatched nonce cookie (login CSRF)", async () => {
    const env = makeEnv();
    const { state } = await startSignIn(env, "returnTo=%2Fadmin");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    const res = (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: "__Host-cohere_oauth_start=wrongnonce12345678" } }), env, cbUrl))!;
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toContain("/login?error=csrf");
    expect(mock.seen.tokenCalls).toBe(0);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM techne_web_sessions").first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("refuses callback when DID document PDS issuer does not match token issuer (issuer pinning)", async () => {
    const env = makeEnv();
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fadmin");
    mock.seen.didDocPds = "https://other.pds.example";
    mock.seen.didDocIssuer = "https://other.pds.example";

    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    const res = (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toContain("/login?error=techne");
    expect(mock.seen.revokeCalls).toBe(1);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM techne_web_sessions").first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("refuses callback when iss param does not match started authorization server", async () => {
    const env = makeEnv();
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fboard");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=https%3A%2F%2Fspoofed.issuer`);
    const res = (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toContain("/login?error=techne");
    expect(mock.seen.tokenCalls).toBe(0);
  });

  it("single-flight refreshes expired access tokens once across concurrent PDS requests", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10; // already expired
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);

    const [r1, r2] = await Promise.all([
      pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID),
      pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID),
    ]);
    expect(r1.ok && r1.response.status).toBe(200);
    expect(r2.ok && r2.response.status).toBe(200);
    expect(mock.seen.refreshCount).toBe(1);
    expect(mock.seen.lastResourceAuth).toBe("DPoP at-refreshed-1");
    const dpopPayload = decodeJwtPart(mock.seen.lastResourceDpop!, 1);
    expect(dpopPayload.ath).toBeTypeOf("string");
  });

  it("keeps the session when a fresh sign-in replaced the grant mid-refresh", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    const cb = (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    const sessionCookie = (cb.headers.getSetCookie?.() ?? []).map(cookiePair).find((c) => c.startsWith("__Host-cohere_techne="))!;
    // The other isolate wins the race: it stores fresh tokens, and the server refuses our spent refresh token.
    mock.seen.refreshHook = async () => {
      await db
        .prepare("UPDATE techne_oauth_sessions SET access_token = 'at-other-isolate', refresh_token = 'rt-other-isolate', expires_at = ?2 WHERE did = ?1")
        .bind(DID, new Date(Date.now() + 3600_000).toISOString())
        .run();
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } });
    };
    const res = await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(res.ok && res.response.status).toBe(200);
    expect(mock.seen.lastResourceAuth).toBe("DPoP at-other-isolate");
    const signedIn = await readTechneSession(new Request(`${ORIGIN}/`, { headers: { Cookie: sessionCookie } }), env);
    expect(signedIn?.did).toBe(DID);
  });

  it("waits for the isolate holding the refresh claim instead of spending the token twice", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);
    // Another isolate holds the claim and stores its new tokens a moment later.
    await db.prepare("UPDATE techne_oauth_sessions SET refresh_lock_until = ?2 WHERE did = ?1").bind(DID, new Date(Date.now() + 10_000).toISOString()).run();
    setTimeout(() => {
      void db
        .prepare("UPDATE techne_oauth_sessions SET access_token = 'at-winner', refresh_token = 'rt-winner', refresh_lock_until = NULL, expires_at = ?2 WHERE did = ?1")
        .bind(DID, new Date(Date.now() + 3600_000).toISOString())
        .run();
    }, 300);
    const res = await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(res.ok && res.response.status).toBe(200);
    expect(mock.seen.refreshCount).toBe(0);
    expect(mock.seen.lastResourceAuth).toBe("DPoP at-winner");
  });

  it("sees the claim holder's success even when the server hands back the same refresh token", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);
    await db.prepare("UPDATE techne_oauth_sessions SET refresh_lock_until = ?2 WHERE did = ?1").bind(DID, new Date(Date.now() + 10_000).toISOString()).run();
    setTimeout(() => {
      void db
        .prepare("UPDATE techne_oauth_sessions SET access_token = 'at-same-rt', refresh_lock_until = NULL, expires_at = ?2 WHERE did = ?1")
        .bind(DID, new Date(Date.now() + 3600_000).toISOString())
        .run();
    }, 300);
    const res = await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(res.ok && res.response.status).toBe(200);
    expect(mock.seen.lastResourceAuth).toBe("DPoP at-same-rt");
  });

  it("revokes the grant a second sign-in replaces", async () => {
    const env = makeEnv();
    const signIn = async () => {
      const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
      const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
      return (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    };
    await signIn();
    expect(mock.seen.revokeCalls).toBe(0);
    mock.seen.refreshToken = "rt-second-device";
    await signIn();
    expect(mock.seen.revokeCalls).toBe(1);
    const row = await db.prepare("SELECT refresh_token FROM techne_oauth_sessions WHERE did = ?1").bind(DID).first<{ refresh_token: string }>();
    expect(row?.refresh_token).toBe("rt-second-device");
  });

  it("does not keep a revoked refresh token when the new grant comes without one", async () => {
    const env = makeEnv();
    const signIn = async () => {
      const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
      const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
      return (await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl))!;
    };
    await signIn();
    mock.seen.refreshToken = null;
    mock.seen.accessToken = "at-second";
    await signIn();
    expect(mock.seen.revokeCalls).toBe(1);
    const row = await db.prepare("SELECT refresh_token FROM techne_oauth_sessions WHERE did = ?1").bind(DID).first<{ refresh_token: string | null }>();
    expect(row?.refresh_token).toBeNull();
  });

  it("forgets the session when the refresh token is refused and nobody rotated it", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);
    mock.seen.refreshHook = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } });
    expect(await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID)).toEqual({
      ok: false,
      reason: "session_gone",
    });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM techne_oauth_sessions").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("treats a transient token endpoint 503 during proactive refresh as unavailable and keeps the session intact", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);
    mock.seen.refreshHook = async () =>
      new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503, headers: { "Content-Type": "application/json" } });

    const res = await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(res).toEqual({ ok: false, reason: "unavailable" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM techne_oauth_sessions").first<{ n: number }>()).toEqual({ n: 1 });
  });

  it("hands a 401 scope refusal back untouched instead of refreshing (the caller may fall back to the service token)", async () => {
    const env = makeEnv();
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);
    // Were it to refresh, this transient failure would turn the scope refusal into "unavailable".
    mock.seen.refreshHook = async () =>
      new Response(JSON.stringify({ error: "server_error" }), { status: 503, headers: { "Content-Type": "application/json" } });

    const res = await pdsSessionFetch(env, DID, "POST", "/xrpc/test.scopeRefused", { contentType: "application/json", body: "{}" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.response.status).toBe(401);
      expect(await res.response.json()).toEqual({ error: "InsufficientScope" });
    }
    expect(mock.seen.refreshCount).toBe(0);
  });

  it("asks for a fresh sign-in (not 'unavailable') when the stored PDS is no longer allowed", async () => {
    const env = makeEnv();
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);
    await db.prepare("UPDATE techne_oauth_sessions SET pds_url = 'http://10.0.0.1' WHERE did = ?1").bind(DID).run();

    expect(await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID)).toEqual({
      ok: false,
      reason: "session_gone",
    });
  });

  it("treats a transient refresh failure after a resource 401 as unavailable instead of returning a stale 401", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = 3600; // Not proactively expired, so resource call runs and returns 401.
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);
    mock.seen.refreshHook = async () =>
      new Response(JSON.stringify({ error: "server_error" }), { status: 503, headers: { "Content-Type": "application/json" } });

    const res = await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(res).toEqual({ ok: false, reason: "unavailable" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM techne_oauth_sessions").first<{ n: number }>()).toEqual({ n: 1 });
  });

  it("uses a fresh access_token from a concurrent re-sign-in even when the new grant has no refresh_token", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = 3600;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);

    // Intercept the initial 401 on listRecords to simulate a concurrent re-sign-in without a refresh_token.
    const origFetch = mock.fetchMock.getMockImplementation()!;
    let replacedOnce = false;
    mock.fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/xrpc/com.atproto.repo.listRecords" && !replacedOnce) {
        replacedOnce = true;
        await db
          .prepare(
            "UPDATE techne_oauth_sessions SET access_token = 'at-resigned-no-rt', refresh_token = NULL, expires_at = ?2, refresh_lock_until = NULL WHERE did = ?1",
          )
          .bind(DID, new Date(Date.now() + 3600_000).toISOString())
          .run();
      }
      return origFetch(input, init);
    });

    const res = await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.response.status).toBe(200);
    expect(mock.seen.refreshCount).toBe(0);
    expect(mock.seen.lastResourceAuth).toBe("DPoP at-resigned-no-rt");
  });

  it("uses a concurrent re-sign-in without refresh_token when our in-flight refresh gets invalid_grant", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);

    mock.seen.refreshHook = async () => {
      await db
        .prepare(
          "UPDATE techne_oauth_sessions SET access_token = 'at-resigned-mid-refresh', refresh_token = NULL, expires_at = ?2, refresh_lock_until = NULL WHERE did = ?1",
        )
        .bind(DID, new Date(Date.now() + 3600_000).toISOString())
        .run();
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } });
    };

    const res = await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.response.status).toBe(200);
    expect(mock.seen.lastResourceAuth).toBe("DPoP at-resigned-mid-refresh");
  });

  it("bounds the refresh lock TTL (~12s) and waiter timeout (~6-8s), returning unavailable on stale lock", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);

    // Check claim TTL written by refreshOAuthSession is bounded (~12s).
    let observedLockDeltaMs = 0;
    mock.seen.refreshHook = async () => {
      const row = await db
        .prepare("SELECT refresh_lock_until FROM techne_oauth_sessions WHERE did = ?1")
        .bind(DID)
        .first<{ refresh_lock_until: string | null }>();
      observedLockDeltaMs = row?.refresh_lock_until ? Date.parse(row.refresh_lock_until) - Date.now() : 0;
      return new Response(JSON.stringify({ error: "server_error" }), { status: 503, headers: { "Content-Type": "application/json" } });
    };
    await pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID);
    expect(observedLockDeltaMs).toBeGreaterThan(0);
    expect(observedLockDeltaMs).toBeLessThanOrEqual(12_500);

    // Now simulate a dead isolate holding the refresh lock and verify the waiter caps within 8s.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await db
        .prepare("UPDATE techne_oauth_sessions SET refresh_lock_until = ?2 WHERE did = ?1")
        .bind(DID, new Date(Date.now() + 12_000).toISOString())
        .run();

      let settled = false;
      const pending = pdsSessionFetch(env, DID, "GET", "/xrpc/com.atproto.repo.listRecords?repo=" + DID).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(8_500);
      expect(settled).toBe(true);
      expect(await pending).toEqual({ ok: false, reason: "unavailable" });
      expect(await db.prepare("SELECT COUNT(*) AS n FROM techne_oauth_sessions").first<{ n: number }>()).toEqual({ n: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries after a transient D1 read error inside the refresh waiter instead of failing immediately", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await db
        .prepare("UPDATE techne_oauth_sessions SET refresh_lock_until = ?2 WHERE did = ?1")
        .bind(DID, new Date(Date.now() + 12_000).toISOString())
        .run();

      let selectCount = 0;
      const flakyDb = {
        ...db,
        prepare(sql: string) {
          const stmt = db.prepare(sql);
          if (!sql.includes("SELECT * FROM techne_oauth_sessions")) return stmt;
          return {
            bind(...params: unknown[]) {
              const bound = stmt.bind(...params);
              return {
                ...bound,
                async first<T = Record<string, unknown>>() {
                  selectCount += 1;
                  // 1st SELECT is pdsSessionFetch, 2nd is refreshOAuthSession, 3rd is the 1st waiter tick!
                  if (selectCount === 3) {
                    throw new Error("D1_TRANSIENT_READ_ERROR");
                  }
                  if (selectCount === 4) {
                    await db
                      .prepare(
                        "UPDATE techne_oauth_sessions SET access_token = 'at-after-d1-glitch', refresh_token = 'rt-after-d1-glitch', refresh_lock_until = NULL, expires_at = ?2 WHERE did = ?1",
                      )
                      .bind(DID, new Date(Date.now() + 3600_000).toISOString())
                      .run();
                  }
                  return bound.first<T>();
                },
              };
            },
          };
        },
      };

      const pending = pdsSessionFetch(
        makeEnv({ cohere: flakyDb as unknown as D1Database }),
        DID,
        "GET",
        "/xrpc/com.atproto.repo.listRecords?repo=" + DID,
      );
      await vi.advanceTimersByTimeAsync(600);
      const res = await pending;
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.response.status).toBe(200);
      expect(mock.seen.lastResourceAuth).toBe("DPoP at-after-d1-glitch");
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces unavailable (not session_gone) if every D1 read in the refresh waiter fails", async () => {
    const env = makeEnv();
    mock.seen.accessToken = "at-expired";
    mock.seen.expiresIn = -10;
    const { nonceCookie, state } = await startSignIn(env, "returnTo=%2Fevents");
    const cbUrl = new URL(`${ORIGIN}/techne/callback?code=auth-code-1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(PDS)}`);
    await handleTechneOAuth(new Request(cbUrl, { headers: { Cookie: nonceCookie } }), env, cbUrl);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await db
        .prepare("UPDATE techne_oauth_sessions SET refresh_lock_until = ?2 WHERE did = ?1")
        .bind(DID, new Date(Date.now() + 12_000).toISOString())
        .run();

      let selectCount = 0;
      const alwaysFlakyWaiterDb = {
        ...db,
        prepare(sql: string) {
          const stmt = db.prepare(sql);
          if (!sql.includes("SELECT * FROM techne_oauth_sessions")) return stmt;
          return {
            bind(...params: unknown[]) {
              const bound = stmt.bind(...params);
              return {
                ...bound,
                async first<T = Record<string, unknown>>() {
                  selectCount += 1;
                  if (selectCount >= 3) throw new Error("D1_TRANSIENT_READ_ERROR");
                  return bound.first<T>();
                },
              };
            },
          };
        },
      };

      const pending = pdsSessionFetch(
        makeEnv({ cohere: alwaysFlakyWaiterDb as unknown as D1Database }),
        DID,
        "GET",
        "/xrpc/com.atproto.repo.listRecords?repo=" + DID,
      );
      await vi.advanceTimersByTimeAsync(8_500);
      expect(await pending).toEqual({ ok: false, reason: "unavailable" });
      expect(await db.prepare("SELECT COUNT(*) AS n FROM techne_oauth_sessions").first<{ n: number }>()).toEqual({ n: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});
