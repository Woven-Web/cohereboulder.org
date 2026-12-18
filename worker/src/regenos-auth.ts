// One-origin XRPC surface backed by Sign in with Techne (worker/src/techne-oauth.ts).
//
// Legacy Scenius email magic-link methods (beginSignup, verifySignup, setSignupProfile,
// createCustodialAccount, verifyEmail) are retired upstream (404) and removed here.
// No browser cookies are ever forwarded to upstream hosts.
//
// GATED ON REGENOS_LOGIN_ENABLED: unless the var is exactly "true", every
// /xrpc route 404s.
//
// How each remaining NSID is served:
//   * social.scenius.getSession        — answered locally from the verified Techne web session
//   * social.scenius.logout            — CSRF-checked sign-out of the Techne web + OAuth session
//   * social.scenius.getSceneMembers   — anonymous public read from REGENOS_BASE_URL
//   * social.scenius.getEventAttendance— anonymous read + mySeat from user's PDS RSVP records
//   * social.scenius.rsvp              — direct ATProto putRecord (community.lexicon.calendar.rsvp)
//                                        on the user's PDS + pub.techne.draft.sync.indexRecord hint
//   * social.scenius.createEvent / updateEvent / deleteEvent
//                                      — Builder+ roster check, forwarded via user's PDS OAuth
//                                        session with atproto-proxy (service-token fallback for
//                                        verified collective Builders+ if OAuth scope is refused)
//   * 7 circle methods                 — pinned to REGENOS_COLLECTIVE_DID, member-gated, forwarded
//                                        via user's PDS OAuth session with atproto-proxy; reads
//                                        pass through COhere's Board moderation filter.

import { EVENT_LISTING_PATHS } from "./events";
import { attendanceCache, attendanceKey } from "./attendance-cache";
import { moderateRecords, type CircleRecord, type ModerationEnv } from "./board-moderation";
import { refuseCrossSiteWrite } from "./csrf";
import { isRosterMember, readRoster } from "./roster";
import {
  hasTechneSessionCookie,
  isTechneEnabled,
  pdsSessionFetch,
  platformProxyHeader,
  publicOrigin,
  readTechneSession,
  readTechneSessionEmail,
  signOutTechneSession,
  type TechneOAuthEnv,
} from "./techne-oauth";

export interface RegenosAuthEnv extends TechneOAuthEnv {
  /** Base URL of regenOS's public /xrpc surface, no trailing slash (shared with events.ts). */
  REGENOS_BASE_URL?: string;
  /** Master switch. Anything but the exact string "true" keeps every /xrpc route a 404. */
  REGENOS_LOGIN_ENABLED?: string;
  /** The COhere collective. Circle (members area) calls are pinned to it. */
  REGENOS_COLLECTIVE_DID?: string;
  /** Collective PDS URL (used as fallback when resolving event CID for RSVPs). */
  REGENOS_PDS_URL?: string;
  REGENOS_PDS_DID?: string;
  /** Optional service token for collective event writes by verified Builders+. */
  REGENOS_SERVICE_TOKEN?: string;
  /** Board moderation & OAuth session storage. */
  cohere?: D1Database;
}

const UPSTREAM_TIMEOUT_MS = 8_000;
const EVENT_COLLECTION = "community.lexicon.calendar.event";
const RSVP_COLLECTION = "community.lexicon.calendar.rsvp";

const BUILDER_ROLES = new Set(["builder", "facilitator", "steward"]);

const ALLOWED_NSIDS = new Set([
  "social.scenius.getSession",
  "social.scenius.logout",
  "social.scenius.createEvent",
  "social.scenius.updateEvent",
  "social.scenius.deleteEvent",
  "social.scenius.rsvp",
  "social.scenius.getEventAttendance",
  "social.scenius.getSceneMembers",
  "social.scenius.createCirclePost",
  "social.scenius.deleteCirclePost",
  "social.scenius.listCirclePosts",
  "social.scenius.getCircleThread",
  "social.scenius.putCircleProfile",
  "social.scenius.deleteCircleProfile",
  "social.scenius.listCircleProfiles",
]);

const CIRCLE_NSIDS = new Set([
  "social.scenius.createCirclePost",
  "social.scenius.deleteCirclePost",
  "social.scenius.listCirclePosts",
  "social.scenius.getCircleThread",
  "social.scenius.putCircleProfile",
  "social.scenius.deleteCircleProfile",
  "social.scenius.listCircleProfiles",
]);

const MODERATED_NSIDS = new Set(["social.scenius.listCirclePosts", "social.scenius.getCircleThread"]);

const EVENT_WRITE_NSIDS = new Set([
  "social.scenius.createEvent",
  "social.scenius.updateEvent",
  "social.scenius.deleteEvent",
]);

const STRIP_RESPONSE = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "set-cookie",
]);
const STRIP_RESPONSE_PREFIX = "access-control-";

// Only an explicit OAuth scope refusal counts: the PDS answers a missing `rpc:`/`repo:` scope with
// 403 ScopeMissingError (@atproto/oauth-scopes). A plain NotAuthorized/Forbidden is a real denial
// and must pass through untouched (never upgraded to the service token, never called a scope problem).
const SCOPE_REFUSAL_CODES = new Set(["ScopeMissingError", "InsufficientScope", "InvalidScope", "insufficient_scope"]);

function json(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export function isRegenosLoginEnabled(env: RegenosAuthEnv): boolean {
  return isTechneEnabled(env);
}

/** Whether this request carries a COhere Techne session cookie. */
export function hasSessionCookie(request: Request): boolean {
  return hasTechneSessionCookie(request);
}

/** Why a putCircleProfile body can't be forwarded, or null if it can. */
function profileProblem(body: ArrayBuffer | undefined): string | null {
  let profile: unknown;
  try {
    profile = (JSON.parse(new TextDecoder().decode(body)) as { profile?: unknown }).profile;
  } catch {
    return "That isn't a profile.";
  }
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) return "That isn't a profile.";
  const links = (profile as { links?: unknown }).links;
  if (links === undefined) return null;
  if (!Array.isArray(links)) return "Links must be a list.";
  for (const link of links) {
    try {
      if (typeof link !== "string" || !["http:", "https:"].includes(new URL(link).protocol)) throw new Error("scheme");
    } catch {
      return "Profile links must be web links (https).";
    }
  }
  return null;
}

const edgeCache = (caches as unknown as { default: Cache }).default;

// ATProto TID generator (13 base32-sortable chars).
const B32 = "234567abcdefghijklmnopqrstuvwxyz";
let lastTidUs = 0n;
function mintTid(): string {
  let us = BigInt(Date.now()) * 1000n;
  if (us <= lastTidUs) us = lastTidUs + 1n;
  lastTidUs = us;
  let v = (us << 10n) | BigInt(Math.floor(Math.random() * 1024));
  let s = "";
  for (let i = 0; i < 13; i += 1) {
    s = B32[Number(v & 31n)] + s;
    v >>= 5n;
  }
  return s;
}

interface RsvpRecordRow {
  uri?: string;
  value?: { subject?: { uri?: string }; status?: string; createdAt?: string };
}

function rsvpStatusOf(raw: unknown): "going" | "interested" | "notgoing" | null {
  const s = typeof raw === "string" ? raw.replace(`${RSVP_COLLECTION}#`, "") : "";
  return s === "going" || s === "interested" || s === "notgoing" ? s : null;
}

/** The person's Techne session is gone (no OAuth row, or the PDS refused the token): sign in again. */
class SessionGone extends Error {}

async function readOwnRsvp(
  env: RegenosAuthEnv,
  did: string,
  eventUri: string,
  origin: string,
): Promise<{ rkey: string; status: "going" | "interested" | "notgoing" | null } | null> {
  let cursor: string | undefined;
  const matches: { rkey: string; status: "going" | "interested" | "notgoing" | null; createdAt: string }[] = [];
  for (let page = 0; page < 10; page += 1) {
    const qs = new URLSearchParams({ repo: did, collection: RSVP_COLLECTION, limit: "100" });
    if (cursor) qs.set("cursor", cursor);
    const res = await pdsSessionFetch(env, did, "GET", `/xrpc/com.atproto.repo.listRecords?${qs}`, { origin });
    // A failed read must not look like "no RSVP yet": the caller would mint a second record.
    if (!res || res.status === 401) throw new SessionGone();
    if (!res.ok) throw new Error(`listRecords ${res.status}`);
    const data = (await res.json().catch(() => ({}))) as { records?: RsvpRecordRow[]; cursor?: string };
    const rows = Array.isArray(data.records) ? data.records : [];
    for (const row of rows) {
      if (row.value?.subject?.uri !== eventUri || typeof row.uri !== "string") continue;
      const rkey = row.uri.split("/").pop();
      if (!rkey) continue;
      matches.push({
        rkey,
        status: rsvpStatusOf(row.value.status),
        createdAt: typeof row.value.createdAt === "string" ? row.value.createdAt : "",
      });
    }
    if (!data.cursor || rows.length === 0) break;
    cursor = data.cursor;
  }
  matches.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return matches[0] ? { rkey: matches[0].rkey, status: matches[0].status } : null;
}

async function resolveEventCid(env: RegenosAuthEnv, base: string, eventDid: string, eventRkey: string): Promise<string | null> {
  const atUri = `at://${eventDid}/${EVENT_COLLECTION}/${eventRkey}`;
  try {
    const res = await fetch(`${base}/xrpc/social.scenius.getEvent?${new URLSearchParams({ uri: atUri })}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as { cid?: unknown };
      if (typeof data.cid === "string" && data.cid) return data.cid;
    }
  } catch {
    // Fall through to PDS getRecord below.
  }

  const pds = env.REGENOS_PDS_URL?.trim().replace(/\/+$/, "");
  if (pds && env.REGENOS_PDS_DID?.trim() === eventDid) {
    try {
      const qs = new URLSearchParams({ repo: eventDid, collection: EVENT_COLLECTION, rkey: eventRkey });
      const res = await fetch(`${pds}/xrpc/com.atproto.repo.getRecord?${qs}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { cid?: unknown };
        if (typeof data.cid === "string" && data.cid) return data.cid;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/** Whether the event takes RSVPs by approval only (true), is open (false), or the read failed (null). */
async function readApprovalMode(base: string, eventDid: string, eventRkey: string): Promise<boolean | null> {
  try {
    const qs = new URLSearchParams({ eventDid, eventRkey });
    const res = await fetch(`${base}/xrpc/social.scenius.getEventAttendance?${qs}`, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as { attendance?: unknown };
    return data.attendance === "open" ? false : data.attendance === "approval" ? true : null;
  } catch {
    return null;
  }
}

async function handleRsvp(request: Request, env: RegenosAuthEnv, base: string, url: URL): Promise<Response> {
  if (request.method !== "POST") return json({ error: "NotFound" }, 404);
  const refused = refuseCrossSiteWrite(request);
  if (refused) return refused;

  const session = await readTechneSession(request, env);
  if (!session) return json({ error: "AuthRequired", message: "Sign in to RSVP." }, 401);

  let body: { eventDid?: unknown; eventRkey?: unknown; intent?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "InvalidRequest", message: "Invalid JSON body." }, 400);
  }
  const eventDid = typeof body.eventDid === "string" ? body.eventDid.trim() : "";
  const eventRkey = typeof body.eventRkey === "string" ? body.eventRkey.trim() : "";
  const intent = body.intent === "going" || body.intent === "notgoing" ? body.intent : null;
  if (!eventDid.startsWith("did:") || !eventRkey || !intent) {
    return json({ error: "InvalidRequest", message: "Missing event or RSVP intent." }, 400);
  }

  const origin = publicOrigin(env, url);
  const eventUri = `at://${eventDid}/${EVENT_COLLECTION}/${eventRkey}`;
  const [cid, existing, approvalOnly] = await Promise.all([
    resolveEventCid(env, base, eventDid, eventRkey),
    readOwnRsvp(env, session.did, eventUri, origin).then(
      (found) => ({ ok: true as const, found }),
      (err: unknown) => ({ ok: false as const, found: null, gone: err instanceof SessionGone }),
    ),
    readApprovalMode(base, eventDid, eventRkey),
  ]);
  // No CID means no event record to point at (deleted or unknown): a strongRef needs one.
  if (!cid) return json({ error: "EventNotFound", message: "That event isn't open for RSVPs." }, 404);
  // Without the person's own RSVPs we can't tell an update from a first RSVP; writing anyway would
  // leave a second, contradicting record.
  if (!existing.ok) {
    if (existing.gone) return json({ error: "AuthRequired", message: "Please sign in with Techne again." }, 401);
    return json({ error: "UpstreamUnavailable", message: "Can't reach Techne right now." }, 502);
  }
  const rkey = existing.found?.rkey ?? mintTid();
  const record = {
    $type: RSVP_COLLECTION,
    subject: { uri: eventUri, cid },
    status: `${RSVP_COLLECTION}#${intent}`,
    createdAt: new Date().toISOString(),
  };

  let putRes: Response | null;
  try {
    putRes = await pdsSessionFetch(env, session.did, "POST", "/xrpc/com.atproto.repo.putRecord", {
      origin,
      contentType: "application/json",
      body: JSON.stringify({
        repo: session.did,
        collection: RSVP_COLLECTION,
        rkey,
        record,
      }),
    });
  } catch {
    return json({ error: "UpstreamUnavailable", message: "Can't reach Techne right now." }, 502);
  }
  if (!putRes) return json({ error: "AuthRequired", message: "Please sign in with Techne again." }, 401);
  if (!putRes.ok) {
    const errBody = (await putRes.json().catch(() => ({}))) as { error?: string; message?: string };
    return json(
      { error: errBody.error ?? "RsvpFailed", message: errBody.message ?? "Could not save your RSVP." },
      putRes.status === 401 ? 401 : putRes.status >= 500 ? 502 : putRes.status,
    );
  }

  const putData = (await putRes.json().catch(() => ({}))) as { uri?: string };
  const rsvpUri = putData.uri ?? `at://${session.did}/${RSVP_COLLECTION}/${rkey}`;
  // Courtesy platform index hint so the AppView updates counts promptly.
  await pdsSessionFetch(env, session.did, "POST", "/xrpc/pub.techne.draft.sync.indexRecord", {
    origin,
    contentType: "application/json",
    proxy: platformProxyHeader(env),
    body: JSON.stringify({ uri: rsvpUri }),
  }).catch(() => {});

  await attendanceCache.delete(attendanceKey(eventDid, eventRkey)).catch(() => {});

  // The seat follows the event's own attendance mode, read from the AppView, never the request body.
  // If that read failed, "requested" is the answer that never overstates.
  const state = intent === "going" ? (approvalOnly === false ? "confirmed" : "requested") : "none";
  return json({ state }, 200);
}

async function handleAttendance(request: Request, env: RegenosAuthEnv, base: string, url: URL): Promise<Response> {
  if (request.method !== "GET") return json({ error: "NotFound" }, 404);
  let upstream: Response;
  try {
    upstream = await fetch(`${base}/xrpc/social.scenius.getEventAttendance${url.search}`, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return json({ error: "UpstreamUnavailable", message: "Can't reach Techne right now." }, 502);
  }
  if (!upstream.ok) return copyResponse(upstream);

  const data = (await upstream.json().catch(() => ({}))) as {
    attendance?: string;
    guests?: { did?: string }[];
    mySeat?: string | null;
  } & Record<string, unknown>;

  const session = await readTechneSession(request, env);
  if (!session) {
    return json({ ...data, mySeat: null }, 200);
  }

  const eventDid = url.searchParams.get("eventDid") ?? "";
  const eventRkey = url.searchParams.get("eventRkey") ?? "";
  const inGuests = Array.isArray(data.guests) && data.guests.some((g) => g?.did === session.did);
  let mySeat: string | null = inGuests ? "confirmed" : null;

  if (eventDid && eventRkey) {
    const eventUri = `at://${eventDid}/${EVENT_COLLECTION}/${eventRkey}`;
    const own = await readOwnRsvp(env, session.did, eventUri, publicOrigin(env, url)).catch(() => null);
    if (own) {
      if (own.status === "notgoing") mySeat = null;
      else if (own.status === "going") mySeat = inGuests ? "confirmed" : data.attendance === "approval" ? "requested" : "confirmed";
    }
  }
  return json({ ...data, mySeat }, 200);
}

function copyResponse(upstream: Response, overrideBody?: BodyInit | null): Response {
  const out = new Response(overrideBody !== undefined ? overrideBody : upstream.body, { status: upstream.status });
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIP_RESPONSE.has(lower) || lower.startsWith(STRIP_RESPONSE_PREFIX)) return;
    out.headers.set(key, value);
  });
  out.headers.set("Cache-Control", "no-store");
  return out;
}

/**
 * GET/POST /xrpc/:nsid — COhere's allowlisted XRPC surface.
 * Everything that isn't an allowlisted method on an enabled flag is one uniform 404.
 */
export async function handleXrpcProxy(
  request: Request,
  env: RegenosAuthEnv,
  url: URL,
): Promise<Response> {
  const base = env.REGENOS_BASE_URL?.trim().replace(/\/+$/, "");
  if (!isRegenosLoginEnabled(env) || !base) {
    return json({ error: "NotFound" }, 404);
  }
  if (request.method !== "GET" && request.method !== "POST") {
    return json({ error: "NotFound" }, 404);
  }

  const nsid = url.pathname.slice("/xrpc/".length);
  if (!ALLOWED_NSIDS.has(nsid)) {
    return json({ error: "NotFound" }, 404);
  }

  // Local Techne session & sign-out
  if (nsid === "social.scenius.getSession") {
    if (request.method !== "GET") return json({ error: "NotFound" }, 404);
    const session = await readTechneSession(request, env);
    if (!session) return json({}, 200);
    return json({ did: session.did, handle: session.handle, kind: "user" }, 200);
  }

  if (nsid === "social.scenius.logout") {
    return signOutTechneSession(request, env, url);
  }

  // Public anonymous roster read
  if (nsid === "social.scenius.getSceneMembers") {
    if (request.method !== "GET") return json({ error: "NotFound" }, 404);
    try {
      const upstream = await fetch(`${base}/xrpc/social.scenius.getSceneMembers${url.search}`, {
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      return copyResponse(upstream);
    } catch {
      return json({ error: "UpstreamUnavailable", message: "Can't reach Techne right now." }, 502);
    }
  }

  // Attendance + RSVP via ATProto PDS records
  if (nsid === "social.scenius.getEventAttendance") {
    return handleAttendance(request, env, base, url);
  }
  if (nsid === "social.scenius.rsvp") {
    return handleRsvp(request, env, base, url);
  }

  let postBody: ArrayBuffer | undefined;
  if (request.method === "POST") postBody = await request.arrayBuffer();

  // Event writes (createEvent / updateEvent / deleteEvent): Builder+ on COhere roster
  if (EVENT_WRITE_NSIDS.has(nsid)) {
    if (request.method !== "POST") return json({ error: "NotFound" }, 404);
    const refused = refuseCrossSiteWrite(request);
    if (refused) return refused;
    const session = await readTechneSession(request, env);
    if (!session) return json({ error: "AuthRequired", message: "Sign in to manage events." }, 401);
    const roster = await readRoster(env);
    if (!roster) return json({ error: "RosterUnavailable", message: "We can't check hosting access right now." }, 503);
    const entry = roster.find((m) => m.did === session.did);
    if (!entry || !BUILDER_ROLES.has(entry.role)) {
      return json({ error: "NotAuthorized", message: "Only builders and organizers can manage events." }, 403);
    }

    let authority: string | undefined;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(postBody)) as { authority?: unknown };
      if (typeof parsed.authority === "string") authority = parsed.authority;
    } catch {
      // let upstream validate malformed JSON
    }

    let upstream: Response | null;
    try {
      upstream = await pdsSessionFetch(env, session.did, "POST", `/xrpc/${nsid}`, {
        origin: publicOrigin(env, url),
        contentType: "application/json",
        proxy: platformProxyHeader(env),
        body: postBody,
      });
    } catch {
      return json({ error: "UpstreamUnavailable", message: "Can't reach Techne right now." }, 502);
    }
    if (!upstream) return json({ error: "AuthRequired", message: "Please sign in with Techne again." }, 401);

    // If upstream PDS/AppView refuses the OAuth scope for a verified Builder+ writing to our
    // collective and the site service token is configured, fall back to the verified service token.
    const svcToken = env.REGENOS_SERVICE_TOKEN?.trim();
    const pinnedScene = env.REGENOS_COLLECTIVE_DID?.trim();
    if (
      (upstream.status === 401 || upstream.status === 403) &&
      svcToken &&
      pinnedScene &&
      authority === pinnedScene
    ) {
      const errData = (await upstream.clone().json().catch(() => ({}))) as { error?: string };
      if (errData.error && SCOPE_REFUSAL_CODES.has(errData.error)) {
        try {
          upstream = await fetch(`${base}/xrpc/${nsid}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              Authorization: `Bearer ${svcToken}`,
            },
            body: postBody,
            redirect: "manual",
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
        } catch {
          return json({ error: "UpstreamUnavailable", message: "Can't reach Techne right now." }, 502);
        }
      }
    }

    if (upstream.ok) {
      await Promise.all(
        EVENT_LISTING_PATHS.map((path) => edgeCache.delete(new Request(new URL(path, url).toString())).catch(() => {})),
      );
    }
    return copyResponse(upstream);
  }

  // Circle methods (Board & People)
  if (CIRCLE_NSIDS.has(nsid)) {
    const pinned = env.REGENOS_COLLECTIVE_DID?.trim();
    let asked: unknown;
    if (request.method === "POST") {
      try {
        asked = (JSON.parse(new TextDecoder().decode(postBody)) as { collective?: unknown }).collective;
      } catch {
        asked = undefined;
      }
    } else {
      asked = url.searchParams.get("collective");
    }
    if (!pinned) return json({ error: "NotConfigured", message: "The members area isn't set up yet." }, 503);
    if (asked !== pinned) return json({ error: "InvalidRequest", message: "That isn't our collective." }, 400);

    if (request.method === "POST") {
      const refused = refuseCrossSiteWrite(request);
      if (refused) return refused;
    }

    const session = await readTechneSession(request, env);
    if (!session) return json({ error: "AuthRequired", message: "Sign in to see the members area." }, 401);
    const member = await isRosterMember(env, session.did);
    if (member === null) return json({ error: "RosterUnavailable", message: "We can't check membership right now." }, 503);
    if (!member) return json({ error: "NotAMember", message: "This is for COhere members." }, 403);

    if (MODERATED_NSIDS.has(nsid) && !env.cohere) {
      return json({ error: "ModerationUnavailable", message: "The Board can't load right now." }, 502);
    }

    if (nsid === "social.scenius.putCircleProfile") {
      const problem = profileProblem(postBody);
      if (problem) return json({ error: "InvalidRequest", message: problem }, 400);
    }

    let upstream: Response | null;
    try {
      upstream = await pdsSessionFetch(
        env,
        session.did,
        request.method as "GET" | "POST",
        `/xrpc/${nsid}${url.search}`,
        {
          origin: publicOrigin(env, url),
          contentType: request.method === "POST" ? "application/json" : undefined,
          proxy: platformProxyHeader(env),
          body: postBody,
        },
      );
    } catch {
      return json({ error: "UpstreamUnavailable", message: "Can't reach Techne right now." }, 502);
    }
    if (!upstream) return json({ error: "AuthRequired", message: "Please sign in with Techne again." }, 401);

    // If upstream PDS/AppView refuses circle scopes under OAuth, return a clear 403 instead of a misleading error.
    if (upstream.status === 403) {
      const errData = (await upstream.clone().json().catch(() => ({}))) as { error?: string; message?: string };
      if (errData.error && SCOPE_REFUSAL_CODES.has(errData.error)) {
        return json(
          {
            error: "ScopeUnavailable",
            message:
              "The members area isn't available through this Techne sign-in yet. Try signing out and signing in again, or check with the organizers.",
          },
          403,
        );
      }
    }

    let outBody: BodyInit | null | undefined;
    if (MODERATED_NSIDS.has(nsid) && upstream.ok && env.cohere) {
      try {
        const page = (await upstream.json()) as { records?: CircleRecord[] } & Record<string, unknown>;
        if (Array.isArray(page.records)) {
          page.records = await moderateRecords(env as ModerationEnv, page.records, async () => session.did);
        }
        outBody = JSON.stringify(page);
      } catch {
        return json({ error: "ModerationUnavailable", message: "The Board can't load right now." }, 502);
      }
    }
    return copyResponse(upstream, outBody);
  }

  return json({ error: "NotFound" }, 404);
}

/** Verified Techne session DID, or null. */
export async function readVerifiedSessionDid(request: Request, env: RegenosAuthEnv): Promise<string | null> {
  return (await readVerifiedSession(request, env))?.did ?? null;
}

/** Verified Techne session DID and handle, or null. */
export async function readVerifiedSession(
  request: Request,
  env: RegenosAuthEnv,
): Promise<{ did: string; handle: string | null } | null> {
  const session = await readTechneSession(request, env);
  return session ? { did: session.did, handle: session.handle } : null;
}

/** Verified home-PDS email from the Techne session, or null. */
export async function readVerifiedSessionEmail(request: Request, env: RegenosAuthEnv): Promise<string | null> {
  if (!isRegenosLoginEnabled(env)) return null;
  return readTechneSessionEmail(request, env);
}
