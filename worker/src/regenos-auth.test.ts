import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { upstreamFetch, deleteCache } = vi.hoisted(() => {
  const upstreamFetch = vi.fn();
  const deleteCache = vi.fn().mockResolvedValue(true);
  vi.stubGlobal("caches", { default: { delete: deleteCache } });
  return { upstreamFetch, deleteCache };
});

import { handleXrpcProxy, type RegenosAuthEnv } from "./regenos-auth";
import { resetRosterCache } from "./roster";
import { seedTechneSession, testD1, testKV } from "./test-d1";

const ORIGIN = "https://cohere.test";
const SCENE = "did:plc:mockscene";
const MEMBER_DID = "did:plc:member123456";
const BUILDER_DID = "did:plc:builder123456";

let db: ReturnType<typeof testD1>;
let kv: ReturnType<typeof testKV>;
let memberCookie: string;
let builderCookie: string;

function makeEnv(extra: Partial<RegenosAuthEnv> = {}): RegenosAuthEnv {
  return {
    cohere: db as unknown as D1Database,
    COHERE_AUTH: kv as unknown as KVNamespace,
    PUBLIC_BASE_URL: ORIGIN,
    REGENOS_LOGIN_ENABLED: "true",
    REGENOS_BASE_URL: "https://upstream.test",
    REGENOS_COLLECTIVE_DID: SCENE,
    ...extra,
  };
}

beforeEach(async () => {
  db = testD1(["../schema.sql"]);
  kv = testKV();
  memberCookie = await seedTechneSession(db, { did: MEMBER_DID, handle: "pia.techne.town", pdsUrl: "https://pds.test" });
  builderCookie = await seedTechneSession(db, { did: BUILDER_DID, handle: "rosa.techne.town", pdsUrl: "https://pds.test" });
  upstreamFetch.mockReset();
  deleteCache.mockClear();
  resetRosterCache();
  vi.stubGlobal("fetch", upstreamFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("XRPC surface backed by Techne OAuth", () => {
  it.each([
    "beginSignup",
    "verifySignup",
    "setSignupProfile",
    "createCustodialAccount",
    "verifyEmail",
    "beginOAuth",
    "oauthCallback",
    "respondToRequest",
    "checkIn",
    "getEvents",
    "createCheckout",
  ])("does not expose retired or unused %s (404)", async (name) => {
    const target = new URL(`/xrpc/social.scenius.${name}`, ORIGIN);
    const res = await handleXrpcProxy(new Request(target), makeEnv(), target);
    expect(res.status).toBe(404);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("answers getSession locally from the Techne web session without calling upstream", async () => {
    const target = new URL("/xrpc/social.scenius.getSession", ORIGIN);
    const anon = await handleXrpcProxy(new Request(target), makeEnv(), target);
    expect(anon.status).toBe(200);
    expect(await anon.json()).toEqual({});

    const authed = await handleXrpcProxy(new Request(target, { headers: { Cookie: memberCookie } }), makeEnv(), target);
    expect(authed.status).toBe(200);
    expect(await authed.json()).toEqual({ did: MEMBER_DID, handle: "pia.techne.town", kind: "user" });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("handles logout locally, clearing cookie and invalidating the session", async () => {
    upstreamFetch.mockResolvedValue(new Response(null, { status: 200 }));
    const target = new URL("/xrpc/social.scenius.logout", ORIGIN);
    const res = await handleXrpcProxy(
      new Request(target, {
        method: "POST",
        headers: { Cookie: memberCookie, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" },
      }),
      makeEnv(),
      target,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const checkUrl = new URL("/xrpc/social.scenius.getSession", ORIGIN);
    const after = await handleXrpcProxy(new Request(checkUrl, { headers: { Cookie: memberCookie } }), makeEnv(), checkUrl);
    expect(await after.json()).toEqual({});
  });

  it("writes RSVP directly to user's PDS via com.atproto.repo.putRecord with DPoP and hints indexRecord", async () => {
    upstreamFetch.mockImplementation(async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("social.scenius.getEvent")) return Response.json({ uri: `at://${SCENE}/community.lexicon.calendar.event/ev1`, cid: "bafycid1" });
      if (u.pathname.endsWith("social.scenius.getEventAttendance")) return Response.json({ attendance: "open", guests: [] });
      if (u.pathname.endsWith("com.atproto.repo.listRecords")) return Response.json({ records: [] });
      if (u.pathname.endsWith("com.atproto.repo.putRecord")) return Response.json({ uri: `at://${MEMBER_DID}/community.lexicon.calendar.rsvp/3k1`, cid: "bafyrsvp1" });
      if (u.pathname.endsWith("pub.techne.draft.sync.indexRecord")) return Response.json({});
      return Response.json({});
    });

    const target = new URL("/xrpc/social.scenius.rsvp", ORIGIN);
    const res = await handleXrpcProxy(
      new Request(target, {
        method: "POST",
        headers: {
          Cookie: `${memberCookie}; cohere_session=private`,
          "Content-Type": "application/json",
          Origin: ORIGIN,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ eventDid: SCENE, eventRkey: "ev1", intent: "going", attendance: "open" }),
      }),
      makeEnv(),
      target,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: "confirmed" });

    const putCall = upstreamFetch.mock.calls.find(([u]) => String(u).includes("com.atproto.repo.putRecord"));
    expect(putCall).toBeTruthy();
    const putHeaders = new Headers(putCall![1]?.headers);
    expect(putHeaders.get("Authorization")).toMatch(/^DPoP /);
    expect(putHeaders.get("DPoP")).toBeTruthy();
    expect(putHeaders.has("atproto-proxy")).toBe(false);
    expect(putHeaders.has("Cookie")).toBe(false);

    const hintCall = upstreamFetch.mock.calls.find(([u]) => String(u).includes("pub.techne.draft.sync.indexRecord"));
    expect(hintCall).toBeTruthy();
    expect(new Headers(hintCall![1]?.headers).get("atproto-proxy")).toBe("did:web:techne.computer#atproto_appview");

    expect(deleteCache).toHaveBeenCalledTimes(1);
    for (const [req] of deleteCache.mock.calls) expect(String(req.url)).not.toContain("/api/events");
  });

  describe("RSVP guards", () => {
    const rsvp = (body: unknown) => {
      const target = new URL("/xrpc/social.scenius.rsvp", ORIGIN);
      return handleXrpcProxy(
        new Request(target, {
          method: "POST",
          headers: { Cookie: memberCookie, "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" },
          body: JSON.stringify(body),
        }),
        makeEnv(),
        target,
      );
    };
    const puts = () => upstreamFetch.mock.calls.filter(([u]) => String(u).includes("com.atproto.repo.putRecord"));

    it("takes the attendance mode from the AppView, not the request body", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("social.scenius.getEvent")) return Response.json({ cid: "bafycid1" });
        if (u.pathname.endsWith("social.scenius.getEventAttendance")) return Response.json({ attendance: "approval", guests: [] });
        if (u.pathname.endsWith("com.atproto.repo.listRecords")) return Response.json({ records: [] });
        return Response.json({ uri: `at://${MEMBER_DID}/community.lexicon.calendar.rsvp/3k1` });
      });
      const res = await rsvp({ eventDid: SCENE, eventRkey: "ev1", intent: "going", attendance: "open" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ state: "requested" });
    });

    it("refuses to write when it can't read the person's existing RSVPs, rather than adding a second record", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("social.scenius.getEvent")) return Response.json({ cid: "bafycid1" });
        if (u.pathname.endsWith("social.scenius.getEventAttendance")) return Response.json({ attendance: "open" });
        if (u.pathname.endsWith("com.atproto.repo.listRecords")) return Response.json({ error: "InternalServerError" }, { status: 500 });
        return Response.json({});
      });
      const res = await rsvp({ eventDid: SCENE, eventRkey: "ev1", intent: "notgoing" });
      expect(res.status).toBe(502);
      expect(puts()).toHaveLength(0);
    });

    it("asks to sign in again when the PDS refuses the session, rather than calling it an outage", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("social.scenius.getEvent")) return Response.json({ cid: "bafycid1" });
        if (u.pathname.endsWith("social.scenius.getEventAttendance")) return Response.json({ attendance: "open" });
        if (u.pathname.endsWith("com.atproto.repo.listRecords")) return Response.json({ error: "InvalidToken" }, { status: 401 });
        if (u.pathname.endsWith("/oauth/token")) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({});
      });
      const res = await rsvp({ eventDid: SCENE, eventRkey: "ev1", intent: "going" });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: "AuthRequired" });
      expect(puts()).toHaveLength(0);
    });

    it("returns 502 UpstreamUnavailable (not 401 AuthRequired) when token refresh fails transiently during RSVP", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("social.scenius.getEvent")) return Response.json({ cid: "bafycid1" });
        if (u.pathname.endsWith("social.scenius.getEventAttendance")) return Response.json({ attendance: "open" });
        if (u.pathname.endsWith("com.atproto.repo.listRecords")) return Response.json({ error: "ExpiredToken" }, { status: 401 });
        if (u.pathname.endsWith("/oauth/token")) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
        return Response.json({});
      });
      const res = await rsvp({ eventDid: SCENE, eventRkey: "ev1", intent: "going" });
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "UpstreamUnavailable" });
      expect(puts()).toHaveLength(0);
      const row = await db.prepare("SELECT did FROM techne_oauth_sessions WHERE did = ?1").bind(MEMBER_DID).first<{ did: string }>();
      expect(row?.did).toBe(MEMBER_DID);
    });

    it("returns 502 UpstreamUnavailable (not 401 AuthRequired) when refresh waiter times out on a stale lock", async () => {
      let rsvpStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        rsvpStarted = resolve;
      });
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("social.scenius.getEvent")) {
          rsvpStarted();
          return Response.json({ cid: "bafycid1" });
        }
        if (u.pathname.endsWith("social.scenius.getEventAttendance")) return Response.json({ attendance: "open" });
        return Response.json({});
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        await db
          .prepare("UPDATE techne_oauth_sessions SET expires_at = ?2, refresh_lock_until = ?3 WHERE did = ?1")
          .bind(MEMBER_DID, new Date(Date.now() - 10_000).toISOString(), new Date(Date.now() + 12_000).toISOString())
          .run();
        const pending = rsvp({ eventDid: SCENE, eventRkey: "ev1", intent: "going" });
        await started;
        await vi.advanceTimersByTimeAsync(8_500);
        const res = await pending;
        expect(res.status).toBe(502);
        expect(await res.json()).toMatchObject({ error: "UpstreamUnavailable" });
        expect(puts()).toHaveLength(0);
        const row = await db.prepare("SELECT did FROM techne_oauth_sessions WHERE did = ?1").bind(MEMBER_DID).first<{ did: string }>();
        expect(row?.did).toBe(MEMBER_DID);
      } finally {
        vi.useRealTimers();
      }
    });

    it("refuses an event it can't resolve instead of writing an RSVP with an empty CID", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("social.scenius.getEvent")) return Response.json({ error: "NotFound" }, { status: 404 });
        if (u.pathname.endsWith("social.scenius.getEventAttendance")) return Response.json({ attendance: "open" });
        if (u.pathname.endsWith("com.atproto.repo.listRecords")) return Response.json({ records: [] });
        return Response.json({});
      });
      const res = await rsvp({ eventDid: SCENE, eventRkey: "gone", intent: "going" });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "EventNotFound" });
      expect(puts()).toHaveLength(0);
    });
  });

  it("reads getEventAttendance anonymously and derives mySeat from user's PDS RSVP records", async () => {
    upstreamFetch.mockImplementation(async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("getEventAttendance")) {
        return Response.json({ confirmed: 1, attendance: "open", guests: [] });
      }
      if (u.pathname.endsWith("com.atproto.repo.listRecords")) {
        return Response.json({
          records: [
            {
              uri: `at://${MEMBER_DID}/community.lexicon.calendar.rsvp/3k1`,
              value: {
                subject: { uri: `at://${SCENE}/community.lexicon.calendar.event/ev1` },
                status: "community.lexicon.calendar.rsvp#going",
                createdAt: "2026-10-10T00:00:00Z",
              },
            },
          ],
        });
      }
      return Response.json({});
    });
    const target = new URL(`/xrpc/social.scenius.getEventAttendance?eventDid=${SCENE}&eventRkey=ev1`, ORIGIN);
    const res = await handleXrpcProxy(new Request(target, { headers: { Cookie: memberCookie } }), makeEnv(), target);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mySeat: "confirmed", attendance: "open" });
  });

  it("gates createEvent to Builder+ on the roster and forwards via PDS OAuth proxy, purging caches", async () => {
    upstreamFetch.mockImplementation(async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("getSceneMembers")) {
        return Response.json({
          members: [
            { did: MEMBER_DID, role: "member" },
            { did: BUILDER_DID, role: "builder" },
          ],
        });
      }
      if (u.pathname.endsWith("createEvent")) return Response.json({ eventUri: `at://${SCENE}/community.lexicon.calendar.event/ev-new` });
      return Response.json({});
    });
    const target = new URL("/xrpc/social.scenius.createEvent", ORIGIN);
    const body = JSON.stringify({ authority: SCENE, rkey: "ev-new", name: "Test", startsAt: "2027-01-01T18:00:00Z" });
    const headers = (cookie: string) => ({
      Cookie: cookie,
      "Content-Type": "application/json",
      Origin: ORIGIN,
      "Sec-Fetch-Site": "same-origin",
    });

    // Plain member refused (403)
    const denied = await handleXrpcProxy(new Request(target, { method: "POST", headers: headers(memberCookie), body }), makeEnv(), target);
    expect(denied.status).toBe(403);

    // Builder allowed
    const allowed = await handleXrpcProxy(new Request(target, { method: "POST", headers: headers(builderCookie), body }), makeEnv(), target);
    expect(allowed.status).toBe(200);
    expect(deleteCache).toHaveBeenCalled();
  });

  describe("event writes when the user's own grant is refused", () => {
    const write = (status: number, error: string) => {
      upstreamFetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("getSceneMembers")) return Response.json({ members: [{ did: BUILDER_DID, role: "builder" }] });
        if (u.pathname.endsWith("deleteEvent")) {
          const bearer = new Headers(init?.headers).get("Authorization");
          if (bearer === "Bearer svc-token") return Response.json({ ok: true });
          return Response.json({ error, message: "no" }, { status });
        }
        return Response.json({});
      });
      const target = new URL("/xrpc/social.scenius.deleteEvent", ORIGIN);
      return handleXrpcProxy(
        new Request(target, {
          method: "POST",
          headers: { Cookie: builderCookie, "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" },
          body: JSON.stringify({ authority: SCENE, rkey: "someone-elses" }),
        }),
        makeEnv({ REGENOS_SERVICE_TOKEN: "svc-token" }),
        target,
      );
    };
    const svcCalls = () =>
      upstreamFetch.mock.calls.filter(([, init]) => new Headers((init as RequestInit | undefined)?.headers).get("Authorization") === "Bearer svc-token");

    it("passes a real denial through and never upgrades it to the site's steward token", async () => {
      const res = await write(403, "NotAuthorized");
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "NotAuthorized" });
      expect(svcCalls()).toHaveLength(0);
    });

    it("falls back to the service token only on an explicit OAuth scope refusal", async () => {
      const res = await write(403, "ScopeMissingError");
      expect(res.status).toBe(200);
      expect(svcCalls()).toHaveLength(1);
    });
  });

  describe("member profiles & circle methods", () => {
    const profileCall = (nsid: string, body: unknown, search = "") => {
      const target = new URL(`/xrpc/social.scenius.${nsid}${search}`, ORIGIN);
      return handleXrpcProxy(
        new Request(target, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Cookie: `${memberCookie}; cohere_session=secret`,
            ...(body === undefined ? {} : { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        makeEnv(),
        target,
      );
    };
    const forwarded = () => upstreamFetch.mock.calls.filter(([u]) => /Circle/.test(String(u)));

    beforeEach(() => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const s = String(input);
        if (s.includes("getSceneMembers")) return Response.json({ members: [{ did: MEMBER_DID, role: "member" }] });
        return new Response(JSON.stringify({ records: [] }), { headers: { "Content-Type": "application/json" } });
      });
    });

    it("forwards listCircleProfiles, putCircleProfile and deleteCircleProfile via PDS OAuth proxy with no cookies", async () => {
      expect((await profileCall("listCircleProfiles", undefined, `?collective=${SCENE}`)).status).toBe(200);
      expect(
        (
          await profileCall("putCircleProfile", {
            collective: SCENE,
            profile: { displayName: "Pia", links: ["https://example.org"], createdAt: "2026-10-12T00:00:00Z" },
          })
        ).status,
      ).toBe(200);
      expect((await profileCall("deleteCircleProfile", { collective: SCENE })).status).toBe(200);
      expect(forwarded()).toHaveLength(3);
      for (const [u, init] of forwarded()) {
        expect(String(u)).toContain("https://pds.test/xrpc/social.scenius.");
        const h = new Headers(init?.headers);
        expect(h.get("Authorization")).toMatch(/^DPoP /);
        expect(h.get("atproto-proxy")).toBe("did:web:techne.computer#atproto_appview");
        expect(h.has("Cookie")).toBe(false);
      }
    });

    it("translates upstream OAuth scope refusal on circle methods into clear 403 ScopeUnavailable", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const s = String(input);
        if (s.includes("getSceneMembers")) return Response.json({ members: [{ did: MEMBER_DID, role: "member" }] });
        return Response.json({ error: "InsufficientScope", message: "missing scope" }, { status: 403 });
      });
      const res = await profileCall("listCircleProfiles", undefined, `?collective=${SCENE}`);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "ScopeUnavailable" });
    });

    it("treats a 401 scope refusal on circle methods as ScopeUnavailable, not 'signed out'", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const s = String(input);
        if (s.includes("getSceneMembers")) return Response.json({ members: [{ did: MEMBER_DID, role: "member" }] });
        return Response.json({ error: "ScopeMissingError", message: "missing scope" }, { status: 401 });
      });
      const res = await profileCall("listCircleProfiles", undefined, `?collective=${SCENE}`);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "ScopeUnavailable" });
    });

    it("passes a real circle denial through rather than calling it a scope problem", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const s = String(input);
        if (s.includes("getSceneMembers")) return Response.json({ members: [{ did: MEMBER_DID, role: "member" }] });
        return Response.json({ error: "NotAuthorized", message: "not a member yet" }, { status: 403 });
      });
      const res = await profileCall("listCircleProfiles", undefined, `?collective=${SCENE}`);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "NotAuthorized" });
    });

    it("returns 502 UpstreamUnavailable on circle calls when token refresh fails transiently", async () => {
      upstreamFetch.mockImplementation(async (input: string | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("getSceneMembers")) return Response.json({ members: [{ did: MEMBER_DID, role: "member" }] });
        if (u.pathname.endsWith("/oauth/token")) return Response.json({ error: "server_error" }, { status: 503 });
        return Response.json({ error: "ExpiredToken" }, { status: 401 });
      });
      const res = await profileCall("listCircleProfiles", undefined, `?collective=${SCENE}`);
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "UpstreamUnavailable" });
      const row = await db.prepare("SELECT did FROM techne_oauth_sessions WHERE did = ?1").bind(MEMBER_DID).first<{ did: string }>();
      expect(row?.did).toBe(MEMBER_DID);
    });

    it("pins profiles to our collective", async () => {
      expect((await profileCall("listCircleProfiles", undefined, "?collective=did:plc:other")).status).toBe(400);
      expect((await profileCall("putCircleProfile", { collective: "did:plc:other", profile: {} })).status).toBe(400);
      expect((await profileCall("deleteCircleProfile", {})).status).toBe(400);
      expect(forwarded()).toHaveLength(0);
    });

    it.each(["javascript:alert(1)", "data:text/html,x", "ftp://example.org", "not a url"])(
      "refuses a profile link that is not a web link: %s",
      async (link) => {
        const res = await profileCall("putCircleProfile", { collective: SCENE, profile: { links: ["https://ok.example", link] } });
        expect(res.status).toBe(400);
        expect(forwarded()).toHaveLength(0);
      },
    );

    it("refuses a profile that is not an object, or links that are not a list", async () => {
      expect((await profileCall("putCircleProfile", { collective: SCENE, profile: "x" })).status).toBe(400);
      expect((await profileCall("putCircleProfile", { collective: SCENE, profile: { links: "https://a.example" } })).status).toBe(400);
    });
  });

  it("keeps the whole proxy off unless enabled", async () => {
    const target = new URL("/xrpc/social.scenius.getSession", ORIGIN);
    expect((await handleXrpcProxy(new Request(target), makeEnv({ REGENOS_LOGIN_ENABLED: "false" }), target)).status).toBe(404);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("returns a controlled 502 if upstream is unreachable", async () => {
    upstreamFetch.mockRejectedValue(new Error("network details"));
    const target = new URL(`/xrpc/social.scenius.getSceneMembers?scene=${SCENE}`, ORIGIN);
    const response = await handleXrpcProxy(new Request(target), makeEnv(), target);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("network details");
  });
});
