// Shared hermetic Techne OAuth 2.1 sign-in helper for Playwright & HTTP e2e lanes.
//
// Walks the real Worker OAuth flow:
//   GET /techne/signin?handle=<handle>&returnTo=/events
//     -> Worker runs PAR + PKCE S256 + DPoP against scripts/regenos-mock.mjs
//     -> 302 to mock PDS /oauth/authorize (with cohere_techne_nonce cookie)
//     -> mock PDS mints authorization code -> 302 to /techne/callback
//     -> Worker verifies state, browser nonce cookie, issuer pinning, PKCE, DPoP token exchange
//     -> Worker stores OAuth + web session in D1 and sets httpOnly cohere_techne cookie
//
// Every authenticated e2e session is therefore a genuine D1-backed OAuth session.

export const PERSONA_HANDLE = {
  "sess-1": "tester.mock.test",
  "tester": "tester.mock.test",
  "sess-steward": "sam.mock.test",
  "sam": "sam.mock.test",
  "sess-builder": "rosa.mock.test",
  "mock-builder": "rosa.mock.test",
  "rosa": "rosa.mock.test",
  "sess-member": "mel.mock.test",
  "mock-member": "mel.mock.test",
  "mel": "mel.mock.test",
  "sess-outsider": "otto.mock.test",
  "mock-outsider": "ollie.mock.test",
  "otto": "otto.mock.test",
  "ollie": "ollie.mock.test",
  "sess-registrant": "reg.mock.test",
  "reg": "reg.mock.test",
  "mock-peer": "pia.mock.test",
  "pia": "pia.mock.test",
  "mock-steward": "claudeji.scenius.social",
};

export function resolvePersonaHandle(who) {
  return PERSONA_HANDLE[who] ?? who;
}

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookiePair(setCookieHeader) {
  return setCookieHeader.split(";")[0].trim();
}

/**
 * Perform a full Techne OAuth sign-in via HTTP against `workerUrl` for `who`
 * (persona alias or handle) and return the `{ name, value, header }` session cookie.
 */
export async function signInCookie(workerUrl, who = "tester.mock.test", returnTo = "/events") {
  const handle = resolvePersonaHandle(who);
  const startUrl = new URL("/techne/signin", workerUrl);
  startUrl.searchParams.set("handle", handle);
  startUrl.searchParams.set("returnTo", returnTo);

  const step1 = await fetch(startUrl, { redirect: "manual" });
  if (step1.status < 300 || step1.status >= 400) {
    throw new Error(`signInCookie(${who}): /techne/signin returned ${step1.status}: ${await step1.text()}`);
  }
  const authLoc = step1.headers.get("location");
  if (!authLoc) throw new Error(`signInCookie(${who}): missing Location on /techne/signin`);

  const nonceCookies = getSetCookies(step1).map(cookiePair).filter(Boolean);
  const step2 = await fetch(new URL(authLoc, workerUrl), { redirect: "manual" });
  if (step2.status < 300 || step2.status >= 400) {
    throw new Error(`signInCookie(${who}): /oauth/authorize returned ${step2.status}: ${await step2.text()}`);
  }
  const cbLoc = step2.headers.get("location");
  if (!cbLoc) throw new Error(`signInCookie(${who}): missing Location on /oauth/authorize`);

  const step3 = await fetch(new URL(cbLoc, workerUrl), {
    redirect: "manual",
    headers: nonceCookies.length ? { Cookie: nonceCookies.join("; ") } : {},
  });
  if (step3.status < 300 || step3.status >= 400) {
    throw new Error(`signInCookie(${who}): /techne/callback returned ${step3.status}: ${await step3.text()}`);
  }
  const cbSetCookies = getSetCookies(step3);
  const sess = cbSetCookies
    .map(cookiePair)
    .find((p) => p.startsWith("__Host-cohere_techne=") || p.startsWith("cohere_techne="));
  if (!sess) {
    throw new Error(
      `signInCookie(${who}): /techne/callback did not set session cookie (Location=${step3.headers.get("location")})`,
    );
  }
  const eq = sess.indexOf("=");
  return {
    name: sess.slice(0, eq),
    value: sess.slice(eq + 1),
    header: sess,
    location: step3.headers.get("location") ?? "/",
  };
}

/** Sign a Playwright BrowserContext in as `who` via the real Worker OAuth flow. */
export async function signInBrowser(context, workerUrl, who = "tester.mock.test", returnTo = "/events") {
  const u = new URL(workerUrl);
  const cookie = await signInCookie(workerUrl, who, returnTo);
  await context.addCookies([
    {
      name: cookie.name,
      value: cookie.value,
      domain: u.hostname,
      path: "/",
      httpOnly: true,
      secure: u.protocol === "https:",
      sameSite: "Lax",
    },
  ]);
  return cookie;
}
