// Hermetic stand-in for the Techne PDS + ATProto OAuth 2.1 AS + Scenius AppView.
// Exercises COhere's Sign in with Techne, RSVP, members Board/People, and
// organizer/hosting lanes WITHOUT touching pds.techne.town or scenius.social.
//
// Point the Worker at it:
//   node scripts/regenos-mock.mjs &                       # listens on :9944
//   npx wrangler dev --port 8787 \
//     --var REGENOS_LOGIN_ENABLED:true \
//     --var REGENOS_BASE_URL:http://127.0.0.1:9944 \
//     --var TECHNE_PDS_URL:http://127.0.0.1:9944 \
//     --var TECHNE_PLC_URL:http://127.0.0.1:9944/plc \
//     --var REGENOS_COLLECTIVE_DID:did:plc:mockscene
//
// Implements:
//   * ATProto OAuth 2.1 metadata (/.well-known/oauth-protected-resource,
//     /.well-known/oauth-authorization-server), PLC DID docs (/plc/:did),
//     com.atproto.identity.resolveHandle, PAR (/oauth/par with DPoP nonce retry),
//     authorize (/oauth/authorize with login_hint auto-approve OR browser picker),
//     token (/oauth/token with PKCE S256 + refresh), and revocation (/oauth/revoke).
//   * PDS endpoints (DPoP-authenticated): com.atproto.server.getSession,
//     com.atproto.repo.putRecord / listRecords / getRecord,
//     pub.techne.draft.sync.indexRecord.
//   * AppView endpoints: getEvents, getEvent (with cid), getEventAttendance
//     (anonymous only), getSceneMembers, setMembership, revokeMembership,
//     proposeInvite, event writes (DPoP or service bearer), and circle methods
//     (DPoP-authenticated).
//   * Legacy retired endpoints (beginSignup, verifySignup, setSignupProfile,
//     createCustodialAccount, verifyEmail, /scenes/<did>/calendar.ics) all 404.
//   * Peepholes: /__setRole, /__expire, /__sawCookies, /__lastInvite.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";

const PORT = Number(process.env.PORT ?? 9944);
const BASE = `http://127.0.0.1:${PORT}`;
const SCENE_DID = "did:plc:mockscene";
const USER_DID = "did:plc:mockuser";
const USER_HANDLE = "tester.mock.test";

/** The one bearer this mock honours — stand-in for REGENOS_SERVICE_TOKEN. */
const SERVICE_TOKEN = "mock-token";
const SERVICE_DID = "did:plc:mockservice";

const PEER_DID = "did:plc:mockpeer";
const PEER_HANDLE = "pia.mock.test";
const OUTSIDER_DID = "did:plc:mockoutsider";
const OUTSIDER_HANDLE = "ollie.mock.test";
const STEWARD_DID = "did:plc:mockji";

const members = new Map([
  [SERVICE_DID, { did: SERVICE_DID, handle: "cohere-site.techne.town", kind: "person", name: null, role: "steward" }],
  ["did:plc:mockji", { did: "did:plc:mockji", handle: "claudeji.techne.town", kind: "person", name: null, role: "steward" }],
  ["did:plc:mockbuilder", { did: "did:plc:mockbuilder", handle: "rosa.mock.test", kind: "person", name: "Rosa Mock", role: "builder" }],
  [USER_DID, { did: USER_DID, handle: USER_HANDLE, kind: "person", name: null, role: "builder" }],
  [PEER_DID, { did: PEER_DID, handle: PEER_HANDLE, kind: "person", name: "Pia Mock", role: "member" }],
  ["did:plc:mocksteward", { did: "did:plc:mocksteward", handle: "sam.mock.test", kind: "person", name: "Sam Mock", role: "steward" }],
  ["did:plc:mockmember", { did: "did:plc:mockmember", handle: "mel.mock.test", kind: "person", name: "Mel Mock", role: "member" }],
]);

/** Known accounts on the mock Techne PDS. */
const ACCOUNTS = [
  { did: USER_DID, handle: USER_HANDLE },
  { did: "did:plc:mocksteward", handle: "sam.mock.test" },
  { did: "did:plc:mockbuilder", handle: "rosa.mock.test", email: "rosa@cohere.test" },
  { did: "did:plc:mockmember", handle: "mel.mock.test" },
  { did: OUTSIDER_DID, handle: "otto.mock.test" },
  { did: OUTSIDER_DID, handle: OUTSIDER_HANDLE },
  { did: "did:plc:mockregistrant", handle: "reg.mock.test", email: "reg@cohere.test" },
  { did: PEER_DID, handle: PEER_HANDLE },
  { did: STEWARD_DID, handle: "claudeji.scenius.social" },
  { did: STEWARD_DID, handle: "claudeji.techne.town" },
];

const PERSONA_ALIASES = {
  "sess-1": USER_DID,
  "sess-steward": "did:plc:mocksteward",
  "sess-builder": "did:plc:mockbuilder",
  "mock-builder": "did:plc:mockbuilder",
  "sess-member": "did:plc:mockmember",
  "mock-member": "did:plc:mockmember",
  "sess-outsider": OUTSIDER_DID,
  "mock-outsider": OUTSIDER_DID,
  "sess-registrant": "did:plc:mockregistrant",
  "mock-peer": PEER_DID,
  "mock-steward": STEWARD_DID,
};

function findAccountByHint(hint) {
  if (!hint) return null;
  const clean = hint.trim().replace(/^@/, "").toLowerCase();
  const byAlias = PERSONA_ALIASES[clean];
  if (byAlias) return findAccountByDid(byAlias);
  const byHandle = ACCOUNTS.find((a) => a.handle.toLowerCase() === clean);
  if (byHandle) return byHandle;
  const byDid = ACCOUNTS.find((a) => a.did.toLowerCase() === clean);
  if (byDid) return byDid;
  for (const m of members.values()) {
    if (m.handle?.toLowerCase() === clean || m.did.toLowerCase() === clean) {
      return { did: m.did, handle: m.handle };
    }
  }
  return null;
}

function findAccountByDid(did) {
  const fromAccounts = ACCOUNTS.find((a) => a.did === did);
  if (fromAccounts) return fromAccounts;
  const m = members.get(did);
  if (m) return { did: m.did, handle: m.handle };
  return null;
}

const CONTACT_EMAILS = new Map();
function emailForDid(did) {
  if (CONTACT_EMAILS.has(did)) return CONTACT_EMAILS.get(did);
  return ACCOUNTS.find((a) => a.did === did && a.email)?.email ?? null;
}

const expiredDids = new Set();
const sawCookies = [];

// ------------------------------------------------------------ OAuth 2.1 state

const MOCK_DPOP_NONCE = "mock-dpop-nonce-1";
const parStore = new Map(); // request_uri -> { client_id, redirect_uri, state, code_challenge, scope, login_hint, prompt }
const codeStore = new Map(); // code -> { did, handle, client_id, redirect_uri, code_challenge, scope }
const accessTokens = new Map(); // access_token -> { did, handle, scope, refreshToken }
const refreshTokens = new Map(); // refresh_token -> { did, handle, scope, accessToken }
let seq = 0;

function decodeJwtPayload(jwt) {
  try {
    const parts = String(jwt ?? "").split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function pkceS256(verifier) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function dpopSession(req) {
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("DPoP ")) return null;
  const token = auth.slice(5).trim();
  const dpop = req.headers.dpop;
  if (!token || !dpop) return null;
  const sess = accessTokens.get(token);
  if (!sess) return null;
  if (expiredDids.has(sess.did)) return null;
  return sess;
}

function bearer(req) {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

const SCOPE_ERROR = {
  error: "NotAuthorized",
  message: "this token is not authorized for this method (scope check)",
};

const MOCK_NOW = process.env.MOCK_NOW ? Date.parse(process.env.MOCK_NOW) : NaN;
if (process.env.MOCK_NOW && Number.isNaN(MOCK_NOW)) throw new Error(`MOCK_NOW is not an ISO instant: ${process.env.MOCK_NOW}`);
const mockNow = () => (Number.isNaN(MOCK_NOW) ? Date.now() : MOCK_NOW);

// ------------------------------------------------------------ seeded calendar

const attendance = new Map();
function seedAttendance(rkey) {
  attendance.set(rkey, {
    confirmed: 2,
    waitlisted: 0,
    requested: 1,
    maxAttendees: null,
    attendance: "open",
    guests: [
      { did: "did:plc:mockguest1", handle: "ana.mock.test" },
      { did: "did:plc:mockguest2", handle: null },
    ],
  });
}

const events = new Map();
function seedEvent() {
  const startsAt = new Date(mockNow() + 7 * 24 * 3600 * 1000).toISOString();
  events.set("ev-seed1", {
    uri: `at://${SCENE_DID}/community.lexicon.calendar.event/ev-seed1`,
    cid: "bafymockevseed1",
    value: {
      name: "Seed Gathering",
      description: "The event that was already on the calendar.",
      createdAt: new Date().toISOString(),
      startsAt,
      mode: "community.lexicon.calendar.event#inperson",
      locations: [
        {
          $type: "community.lexicon.location.address",
          name: "Mock Hall",
          street: "100 Mock St",
          locality: "Boulder",
          region: "CO",
          postalCode: "80302",
          country: "US",
        },
      ],
    },
  });
  const wasAt = new Date(mockNow() - 21 * 24 * 3600 * 1000).toISOString();
  events.set("ev-seed0", {
    uri: `at://${SCENE_DID}/community.lexicon.calendar.event/ev-seed0`,
    cid: "bafymockevseed0",
    value: {
      name: "Last Month's Potluck",
      description: "Already happened — the admin list keeps it, /api/events drops it.",
      createdAt: wasAt,
      startsAt: wasAt,
      endsAt: new Date(mockNow() - 21 * 24 * 3600 * 1000 + 2 * 3600 * 1000).toISOString(),
      mode: "community.lexicon.calendar.event#inperson",
      locations: [
        {
          $type: "community.lexicon.location.address",
          name: "The Old Barn",
          locality: "Boulder",
          region: "CO",
          country: "US",
        },
      ],
    },
  });
  seedAttendance("ev-seed1");
  seedAttendance("ev-seed0");
}
seedEvent();

function json(res, status, data, extraHeaders = []) {
  res.writeHead(status, [["content-type", "application/json"], ...extraHeaders]);
  res.end(JSON.stringify(data));
}

function readRawBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw));
  });
}

async function readBody(req) {
  const raw = await readRawBody(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function recordFromInput(rkey, input) {
  const anyAddress =
    input.placeName || input.street || input.locality || input.region || input.postalCode;
  return {
    uri: `at://${input.authority ?? USER_DID}/community.lexicon.calendar.event/${rkey}`,
    cid: `bafymock${rkey}`,
    value: {
      name: input.name,
      description: input.description,
      createdAt: new Date().toISOString(),
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      mode: input.mode ? `community.lexicon.calendar.event#${input.mode}` : undefined,
      locations: anyAddress
        ? [
            {
              $type: "community.lexicon.location.address",
              name: input.placeName,
              street: input.street,
              locality: input.locality,
              region: input.region,
              postalCode: input.postalCode,
              country: input.country,
            },
          ]
        : [],
    },
  };
}

const ANON_ONLY = new Set([
  "social.scenius.getEvents",
  "social.scenius.getEvent",
  "social.scenius.getEventAttendance",
]);

/** RSVP records per user DID (rkey -> full ATProto record), plus synced seat state. */
const mySeats = new Map(); // `${did}|${eventRkey}` -> "confirmed" | "requested"
const userRsvps = new Map(); // did -> Map(rsvpRkey -> { uri, cid, value })

function guestsFor(rkey, seeded) {
  const out = [...seeded];
  for (const [key, state] of mySeats) {
    const [did, seatRkey] = key.split("|");
    if (seatRkey === rkey && state === "confirmed") {
      out.push({ did, handle: members.get(did)?.handle ?? findAccountByDid(did)?.handle ?? null });
    }
  }
  return out;
}

function listUserRsvpRecords(did) {
  const explicit = userRsvps.get(did) ?? new Map();
  const out = [...explicit.values()];
  const coveredUris = new Set(out.map((r) => r.value?.subject?.uri));
  for (const [key, state] of mySeats) {
    const [seatDid, eventRkey] = key.split("|");
    if (seatDid !== did || state !== "confirmed") continue;
    const eventUri = `at://${SCENE_DID}/community.lexicon.calendar.event/${eventRkey}`;
    if (coveredUris.has(eventUri)) continue;
    out.push({
      uri: `at://${did}/community.lexicon.calendar.rsvp/seed-${eventRkey}`,
      cid: `bafyseedrsvp${eventRkey}`,
      value: {
        $type: "community.lexicon.calendar.rsvp",
        subject: { uri: eventUri, cid: events.get(eventRkey)?.cid ?? `bafymock${eventRkey}` },
        status: "community.lexicon.calendar.rsvp#going",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    });
  }
  return out;
}

// ------------------------------------------------------- members area (circle)

const POST_COLLECTION = "coop.lexicon.post";
const POST_FIELDS = new Set(["text", "facets", "title", "subject", "reply", "tags", "langs", "createdAt"]);
const circlePosts = new Map();
let tidCounter = 0;
function nextTid() {
  tidCounter += 1;
  return `3m${String(tidCounter).padStart(8, "0")}`;
}
function seedPost(author, text, extra = {}, minutesAgo = 0) {
  const rkey = nextTid();
  const uri = `at://${author}/${POST_COLLECTION}/${rkey}`;
  circlePosts.set(uri, {
    uri, cid: `bafy${rkey}`, author, spaceUri: `at://${author}/coop.lexicon.space.circle/${SCENE_DID}`,
    record: { text, createdAt: new Date(mockNow() - minutesAgo * 60_000).toISOString(), ...extra },
  });
  return uri;
}
function seedCircle() {
  const ride = seedPost(PEER_DID, "Two seats open from Longmont to Saturday's work day. Leaving 8:15, back by dark.", { title: "Seats to Saturday", tags: ["rideshare"], langs: ["en"] }, 60 * 26);
  seedPost(USER_DID, "Count me in for one of them!", { reply: { root: { uri: ride, cid: `bafy${ride.split("/").pop()}` }, parent: { uri: ride, cid: `bafy${ride.split("/").pop()}` } }, langs: ["en"] }, 60 * 25);
  seedPost(PEER_DID, "Spare squash, a lot of it. Come get some.", { tags: ["offers", "harvest"], langs: ["en"] }, 60 * 5);
  seedPost("did:plc:mockbuilder", "Gracias a todas las personas que cocinaron el domingo.", { tags: ["gratitude"], langs: ["es"] }, 60 * 2);
}
seedCircle();

const PROFILE_FIELDS = new Set(["displayName", "bio", "avatar", "links", "createdAt"]);
const circleProfiles = new Map();
const publicProfiles = new Map([
  ["did:plc:mockbuilder", { displayName: "Rosa Mock", bio: "Seed saver and fiddler. Find me at the Thursday market.", createdAt: "2026-09-01T00:00:00.000Z" }],
]);
function seedProfiles() {
  circleProfiles.set(PEER_DID, {
    uri: `at://${PEER_DID}/coop.lexicon.profile/${SCENE_DID}`, cid: "bafyprofilepeer", author: PEER_DID,
    spaceUri: `at://${PEER_DID}/coop.lexicon.space.circle/${SCENE_DID}`, profileSource: "contextual",
    record: { displayName: "Pia Mock", bio: "I keep bees near Lyons and grow too much squash.", links: ["https://example.org/pia"], createdAt: "2026-09-02T00:00:00.000Z" },
  });
}
seedProfiles();

if (process.env.MOCK_RICH_SEED === "1") {
  const people = [
    ["did:plc:mockmara", "mara.mock.test", "Mara Okonkwo", "Mycologist and tea person. Ask me about the oyster logs behind the library.", "https://example.org/mara"],
    ["did:plc:mockteo", "teo.mock.test", "Teo Ramírez", "Carpenter, cook, and keeper of the long table. Happy to lend tools and hands.", null],
    ["did:plc:mocklin", "lin.mock.test", "Lin Aoki", "I run a small seed library out of a bicycle trailer.", "https://example.org/lin"],
    ["did:plc:mockdev", "dev.mock.test", "Devika Rao", "Sound healer and watershed volunteer. Boulder Creek mornings.", null],
    ["did:plc:mockwren", "wren.mock.test", "Wren Calloway", "New to the Front Range, here to listen and carry chairs.", null],
  ];
  for (const [did, handle, name, bio, link] of people) {
    members.set(did, { did, handle, kind: "person", name, role: "member" });
    ACCOUNTS.push({ did, handle });
    circleProfiles.set(did, {
      uri: `at://${did}/coop.lexicon.profile/${SCENE_DID}`, cid: `bafyprofile${handle}`, author: did,
      spaceUri: `at://${did}/coop.lexicon.space.circle/${SCENE_DID}`, profileSource: "contextual",
      record: { displayName: name, bio, ...(link ? { links: [link] } : {}), createdAt: "2026-09-03T00:00:00.000Z" },
    });
  }
  const soon = (days, name, description, place) => {
    const startsAt = new Date(mockNow() + days * 24 * 3600 * 1000).toISOString();
    const rkey = `ev-rich${days}`;
    events.set(rkey, {
      uri: `at://${SCENE_DID}/community.lexicon.calendar.event/${rkey}`,
      cid: `bafymock${rkey}`,
      value: { name, description, createdAt: new Date().toISOString(), startsAt, mode: "community.lexicon.calendar.event#inperson",
        locations: [{ $type: "community.lexicon.location.address", name: place, locality: "Boulder", region: "CO", country: "US" }] },
    });
    seedAttendance(rkey);
    return rkey;
  };
  const eTable = soon(3, "Long Table Supper", "A shared meal under the cottonwoods. Bring a dish and a chair.", "Eben G. Fine Park");
  const eCreek = soon(9, "Creek Walk and Listening Circle", "A slow walk along Boulder Creek, ending in a circle.", "Boulder Creek Path");
  for (const did of ["did:plc:mockmara", "did:plc:mockteo", "did:plc:mocklin", "did:plc:mockdev", PEER_DID]) {
    mySeats.set(`${did}|ev-seed1`, "confirmed");
    mySeats.set(`${did}|${eTable}`, "confirmed");
  }
  mySeats.set(`did:plc:mockmara|${eCreek}`, "confirmed");
  seedPost("did:plc:mockmara", "Anyone have a spare 10x10 canopy for the Saturday tea table? I can trade you a jar of reishi honey.", { title: "Canopy wanted", tags: ["requests"], langs: ["en"] }, 60 * 9);
  seedPost("did:plc:mockteo", "Long table build day is Thursday at 3. Bring a drill if you have one, and gloves.", { title: "Long table build day", tags: ["offers", "building"], langs: ["en"] }, 60 * 14);
  seedPost("did:plc:mocklin", "Seeds for the autumn swap are sorted into envelopes. Kale, calendula, three kinds of beans. Come early; the beans go fast.", { tags: ["harvest"], langs: ["en"] }, 60 * 3);
  seedPost(STEWARD_DID, "Welcome, everyone. Be kind, stay curious, and tell us if a post doesn't feel right. Use Report on any post.", { title: "Welcome to the Board", tags: ["welcome"], langs: ["en"] }, 60 * 40);
}

if (process.env.MOCK_NOTIFY === "1") {
  const ended = (rkey, name, hoursAgo, lengthH, place, description) => {
    const endsAt = new Date(mockNow() - hoursAgo * 3600_000);
    events.set(rkey, {
      uri: `at://${SCENE_DID}/community.lexicon.calendar.event/${rkey}`,
      cid: `bafymock${rkey}`,
      value: { name, description, createdAt: new Date(endsAt.getTime() - 7 * 86_400_000).toISOString(),
        startsAt: new Date(endsAt.getTime() - lengthH * 3600_000).toISOString(), endsAt: endsAt.toISOString(),
        mode: "community.lexicon.calendar.event#inperson",
        locations: [{ $type: "community.lexicon.location.address", name: place, locality: "Boulder", region: "CO", country: "US" }] },
    });
    seedAttendance(rkey);
    mySeats.set(`${USER_DID}|${rkey}`, "confirmed");
    mySeats.set(`${PEER_DID}|${rkey}`, "confirmed");
  };
  ended("ev-ended1", "Honoring Water | with Angelique", 1.5, 1.25, "Boulder Creek Path", "A slow walk to our local waters.");
  ended("ev-ended2", "Soup Night at the Barn", 20, 2, "The Old Barn", "Bring a bowl.");
  CONTACT_EMAILS.set(PEER_DID, "pia@example.test");
  CONTACT_EMAILS.set("did:plc:mockbuilder", "bea@example.test");
}

if (process.env.MOCK_GUIDE === "1") {
  const RENAME = { "Pia Mock": "Pia Hansen", "Rosa Mock": "Rosa Delgado", "Sam Mock": "Sam Whitaker", "Mel Mock": "Mel Ortiz" };
  const handle = (h) => (h && h.endsWith(".mock.test") ? h.replace(/\.mock\.test$/, ".example.org") : h);
  members.get(STEWARD_DID).name = "Jo Bennett";
  members.get(STEWARD_DID).handle = "jo.example.org";
  for (const m of members.values()) { m.handle = handle(m.handle); if (RENAME[m.name]) m.name = RENAME[m.name]; }
  for (const a of ACCOUNTS) a.handle = handle(a.handle);
  for (const p of [...circleProfiles.values()].map((r) => r.record).concat([...publicProfiles.values()])) {
    if (RENAME[p.displayName]) p.displayName = RENAME[p.displayName];
  }
  CONTACT_EMAILS.set(PEER_DID, "pia@example.org");
  CONTACT_EMAILS.set("did:plc:mockbuilder", "rosa@example.org");
  for (const [, seats] of attendance) seats.guests = (seats.guests ?? []).map((g) => ({ ...g, handle: handle(g.handle) }));
  if (process.env.MOCK_GUIDE_EVENTS) {
    const rows = JSON.parse(readFileSync(process.env.MOCK_GUIDE_EVENTS, "utf8"));
    events.clear();
    for (const key of [...mySeats.keys()]) mySeats.delete(key);
    const crowd = ["did:plc:mockmara", "did:plc:mockteo", "did:plc:mocklin", "did:plc:mockdev", "did:plc:mockwren", "did:plc:mockbuilder"];
    rows.forEach((e, i) => {
      const l = e.location ?? {};
      events.set(e.rkey, {
        uri: `at://${SCENE_DID}/community.lexicon.calendar.event/${e.rkey}`,
        cid: `bafymock${e.rkey}`,
        value: { name: e.name, description: e.description ?? undefined, createdAt: "2026-10-01T00:00:00.000Z", startsAt: e.startsAt, endsAt: e.endsAt ?? undefined,
          mode: "community.lexicon.calendar.event#inperson",
          locations: l.name || l.street ? [{ $type: "community.lexicon.location.address", name: l.name, street: l.street, locality: l.locality, region: l.region, postalCode: l.postalCode, country: "US" }] : [] },
      });
      attendance.set(e.rkey, { confirmed: 0, waitlisted: 0, requested: 0, maxAttendees: null, attendance: "open", guests: [] });
      for (const did of crowd.slice(0, 1 + (i % crowd.length))) mySeats.set(`${did}|${e.rkey}`, "confirmed");
    });
    for (const rkey of (process.env.GUIDE_SEATS ?? "").split(",").filter(Boolean)) mySeats.set(`${PEER_DID}|${rkey}`, "confirmed");
    for (const [key] of mySeats) attendance.get(key.split("|")[1]).confirmed += 1;
  }
}

const REPO_RECORDS = new Map();
if (process.env.MOCK_PAST_FESTIVAL) {
  events.delete("ev-seed0");
  if (process.env.MOCK_PAST_FESTIVAL !== "upcoming") events.clear();
  const place = { $type: "community.lexicon.location.address", name: "The Grange", street: "12 Mock Ln", locality: "Boulder", region: "CO", postalCode: "80302", country: "US" };
  const add = (rkey, name, startsAt, hours = 2, extra = {}) => REPO_RECORDS.set(rkey, {
    uri: `at://${SCENE_DID}/community.lexicon.calendar.event/${rkey}`,
    cid: `mockcid-${rkey}`,
    value: {
      $type: "community.lexicon.calendar.event", name, startsAt,
      endsAt: new Date(Date.parse(startsAt) + hours * 3600_000).toISOString(),
      createdAt: "2026-09-01T00:00:00.000Z", locations: [place],
      description: `${name}, as the hosts described it.\n\nA second paragraph, with more about the evening.`,
      rsvpExpected: true, ...extra,
    },
  });
  add("ev-opening", "The Mock Invocation (Opening)", "2026-10-15T23:30:00.000Z", 3);
  add("ev-water", "Honoring the Creek", "2026-10-16T15:00:00.000Z", 1);
  add("ev-test1", "TEST", "2026-10-16T21:36:00.000Z", 0.1);
  add("ev-test2", "test", "2026-10-16T22:50:00.000Z", 0.1);
  add("ev-birds", "Mindful Birding", "2026-10-17T15:00:00.000Z");
  add("ev-market", "Free Market", "2026-10-17T16:00:00.000Z");
  add("ev-skills", "Skill Share Fest", "2026-10-17T19:00:00.000Z", 6);
  add("ev-film", "Film Night", "2026-10-19T00:30:00.000Z");
  add("ev-called-off", "The Called-Off Picnic", "2026-10-20T18:00:00.000Z", 2, { status: "community.lexicon.calendar.event#cancelled" });
  add("ev-trees", "Be More Like Trees", "2026-10-20T20:00:00.000Z", 1);
  add("ev-stitch", "Social Stitchers", "2026-10-22T19:00:00.000Z");
  add("ev-jam", "Writer's Block Jam", "2026-10-22T03:00:00.000Z", 1.5);
  add("ev-song", "Community Song Circle", "2026-10-24T18:00:00.000Z", 1.5);
  add("ev-closing", "The Mock Integration (Closing)", "2026-10-25T22:00:00.000Z", 4);
  add("ev-not-listed", "Not On The Appview", new Date(mockNow() + 30 * 24 * 3600_000).toISOString());
}

function circleSubject(req, res, url) {
  const person = dpopSession(req);
  if (!person) {
    json(res, 401, { error: "AuthRequired", message: "sign in first" });
    return null;
  }
  if (req.method === "GET" && url.searchParams.get("collective") !== SCENE_DID) {
    json(res, 400, { error: "InvalidRequest", message: "collective is not a known circle" });
    return null;
  }
  return person;
}

function pageOf(records, url) {
  const cursor = url.searchParams.get("cursor");
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 100);
  const sorted = records.sort((a, b) => (a.uri < b.uri ? -1 : 1)).filter((r) => !cursor || r.uri > cursor);
  const slice = sorted.slice(0, limit);
  return { records: slice, ...(sorted.length > limit ? { cursor: slice[slice.length - 1].uri } : {}) };
}

function readableCirclePosts(person) {
  if (!members.has(person.did)) return [];
  return [...circlePosts.values()].filter((p) => p.author === person.did || members.has(p.author));
}

let lastInvite = null;

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  if (req.headers.cookie) sawCookies.push(req.headers.cookie);

  // ------------------------------------------------ OAuth 2.1 + PLC endpoints

  if (url.pathname === "/.well-known/oauth-protected-resource" && req.method === "GET") {
    return json(res, 200, { resource: BASE, authorization_servers: [BASE] });
  }

  if (url.pathname === "/.well-known/oauth-authorization-server" && req.method === "GET") {
    return json(res, 200, {
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      pushed_authorization_request_endpoint: `${BASE}/oauth/par`,
      revocation_endpoint: `${BASE}/oauth/revoke`,
      require_pushed_authorization_requests: true,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      dpop_signing_alg_values_supported: ["ES256"],
      scopes_supported: ["atproto", "transition:email", "transition:generic"],
      prompt_values_supported: ["none", "login", "consent", "select_account", "create"],
    });
  }

  if (url.pathname.startsWith("/plc/") && req.method === "GET") {
    const did = decodeURIComponent(url.pathname.slice("/plc/".length));
    const acct = findAccountByDid(did);
    if (!acct) return json(res, 404, { error: "NotFound" });
    return json(res, 200, {
      id: acct.did,
      alsoKnownAs: acct.handle ? [`at://${acct.handle}`] : [],
      service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: BASE }],
    });
  }

  if (url.pathname === "/oauth/par" && req.method === "POST") {
    const dpopPayload = decodeJwtPayload(req.headers.dpop);
    if (!dpopPayload || dpopPayload.htm !== "POST") {
      return json(res, 400, { error: "invalid_dpop_proof" });
    }
    if (dpopPayload.nonce !== MOCK_DPOP_NONCE) {
      return json(res, 400, { error: "use_dpop_nonce" }, [["dpop-nonce", MOCK_DPOP_NONCE]]);
    }
    const form = new URLSearchParams(await readRawBody(req));
    const client_id = form.get("client_id") ?? "";
    const redirect_uri = form.get("redirect_uri") ?? "";
    const state = form.get("state") ?? "";
    const code_challenge = form.get("code_challenge") ?? "";
    const scope = form.get("scope") ?? "atproto";
    const login_hint = form.get("login_hint") ?? "";
    const prompt = form.get("prompt") ?? "";
    if (!client_id || !redirect_uri || !state || !code_challenge) {
      return json(res, 400, { error: "invalid_request" });
    }
    const request_uri = `urn:ietf:params:oauth:request_uri:mock-${++seq}`;
    parStore.set(request_uri, { client_id, redirect_uri, state, code_challenge, scope, login_hint, prompt });
    return json(res, 201, { request_uri, expires_in: 60 }, [["dpop-nonce", MOCK_DPOP_NONCE]]);
  }

  if (url.pathname === "/oauth/authorize" && req.method === "GET") {
    const requestUri = url.searchParams.get("request_uri") ?? "";
    const par = parStore.get(requestUri);
    if (!par) return json(res, 400, { error: "invalid_request", message: "unknown request_uri" });

    if (url.searchParams.get("cancel") === "1") {
      parStore.delete(requestUri);
      const cb = new URL(par.redirect_uri);
      cb.searchParams.set("error", "access_denied");
      cb.searchParams.set("state", par.state);
      cb.searchParams.set("iss", BASE);
      res.writeHead(302, { Location: cb.toString() });
      return res.end();
    }

    const chosenHint = url.searchParams.get("persona") || par.login_hint;
    const acct = findAccountByHint(chosenHint);
    if (acct) {
      parStore.delete(requestUri);
      const code = `mock-code-${++seq}`;
      codeStore.set(code, {
        did: acct.did,
        handle: acct.handle,
        client_id: par.client_id,
        redirect_uri: par.redirect_uri,
        code_challenge: par.code_challenge,
        scope: par.scope,
      });
      const cb = new URL(par.redirect_uri);
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", par.state);
      cb.searchParams.set("iss", BASE);
      res.writeHead(302, { Location: cb.toString() });
      return res.end();
    }

    const links = ACCOUNTS.filter((a, i, arr) => arr.findIndex((x) => x.handle === a.handle) === i)
      .map((a) => {
        const href = `/oauth/authorize?client_id=${encodeURIComponent(par.client_id)}&request_uri=${encodeURIComponent(requestUri)}&persona=${encodeURIComponent(a.handle)}`;
        return `<li><a href="${href}" data-persona="${escapeHtml(a.handle)}">${escapeHtml(a.handle)}</a></li>`;
      })
      .join("");
    const cancelHref = `/oauth/authorize?client_id=${encodeURIComponent(par.client_id)}&request_uri=${encodeURIComponent(requestUri)}&cancel=1`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mock Techne Sign-in</title></head>
<body data-prompt="${escapeHtml(par.prompt || "login")}">
  <h1>${par.prompt === "create" ? "Create a Techne account" : "Sign in to Techne"}</h1>
  <p data-testid="mock-prompt">${escapeHtml(par.prompt || "login")}</p>
  <ul>${links}</ul>
  <p><a href="${cancelHref}" data-testid="mock-cancel">Cancel</a></p>
</body></html>`,
    );
  }

  if (url.pathname === "/oauth/token" && req.method === "POST") {
    const dpopPayload = decodeJwtPayload(req.headers.dpop);
    if (!dpopPayload || dpopPayload.htm !== "POST") {
      return json(res, 400, { error: "invalid_dpop_proof" });
    }
    const form = new URLSearchParams(await readRawBody(req));
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      const redirectUri = form.get("redirect_uri") ?? "";
      const clientId = form.get("client_id") ?? "";
      const entry = codeStore.get(code);
      codeStore.delete(code);
      if (!entry || entry.redirect_uri !== redirectUri || entry.client_id !== clientId) {
        return json(res, 400, { error: "invalid_grant" });
      }
      if (!verifier || pkceS256(verifier) !== entry.code_challenge) {
        return json(res, 400, { error: "invalid_grant", error_description: "PKCE mismatch" });
      }
      const accessToken = `mock-at-${++seq}`;
      const refreshToken = `mock-rt-${++seq}`;
      accessTokens.set(accessToken, { did: entry.did, handle: entry.handle, scope: entry.scope, refreshToken });
      refreshTokens.set(refreshToken, { did: entry.did, handle: entry.handle, scope: entry.scope, accessToken });
      return json(
        res,
        200,
        {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: "DPoP",
          sub: entry.did,
          scope: entry.scope,
          expires_in: 3600,
        },
        [["dpop-nonce", MOCK_DPOP_NONCE]],
      );
    }
    if (grantType === "refresh_token") {
      const rt = form.get("refresh_token") ?? "";
      const entry = refreshTokens.get(rt);
      if (!entry || expiredDids.has(entry.did)) {
        return json(res, 400, { error: "invalid_grant" });
      }
      refreshTokens.delete(rt);
      accessTokens.delete(entry.accessToken);
      const accessToken = `mock-at-${++seq}`;
      const refreshToken = `mock-rt-${++seq}`;
      accessTokens.set(accessToken, { did: entry.did, handle: entry.handle, scope: entry.scope, refreshToken });
      refreshTokens.set(refreshToken, { did: entry.did, handle: entry.handle, scope: entry.scope, accessToken });
      return json(
        res,
        200,
        {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: "DPoP",
          sub: entry.did,
          scope: entry.scope,
          expires_in: 3600,
        },
        [["dpop-nonce", MOCK_DPOP_NONCE]],
      );
    }
    return json(res, 400, { error: "unsupported_grant_type" });
  }

  if (url.pathname === "/oauth/revoke" && req.method === "POST") {
    const form = new URLSearchParams(await readRawBody(req));
    const tok = form.get("token") ?? "";
    const rt = refreshTokens.get(tok);
    if (rt) {
      refreshTokens.delete(tok);
      accessTokens.delete(rt.accessToken);
    }
    const at = accessTokens.get(tok);
    if (at) {
      accessTokens.delete(tok);
      refreshTokens.delete(at.refreshToken);
    }
    return json(res, 200, {});
  }

  // ------------------------------------------------ XRPC + peepholes

  const nsid = url.pathname.replace(/^\/xrpc\//, "");
  const token = bearer(req);
  if (token !== null && token !== SERVICE_TOKEN) {
    return json(res, 403, SCOPE_ERROR);
  }
  if (token === SERVICE_TOKEN && ANON_ONLY.has(nsid)) {
    return json(res, 403, SCOPE_ERROR);
  }
  const asService = token === SERVICE_TOKEN;
  const user = dpopSession(req);
  console.log(`${req.method} ${url.pathname}${url.search} user=${user?.handle ?? "-"} svc=${asService}`);

  switch (nsid) {
    case "com.atproto.identity.resolveHandle": {
      const handle = url.searchParams.get("handle") ?? "";
      const acct = findAccountByHint(handle);
      if (!acct) return json(res, 400, { error: "InvalidRequest", message: "Unable to resolve handle" });
      return json(res, 200, { did: acct.did });
    }

    case "com.atproto.server.getSession": {
      if (!user) return json(res, 401, { error: "ExpiredToken", message: "Authentication Required" });
      const email = emailForDid(user.did);
      return json(res, 200, {
        did: user.did,
        handle: user.handle,
        ...(email ? { email, emailConfirmed: true } : {}),
      });
    }

    case "com.atproto.repo.listRecords": {
      const repo = url.searchParams.get("repo") ?? "";
      const collection = url.searchParams.get("collection") ?? "";
      if (collection === "community.lexicon.calendar.rsvp") {
        return json(res, 200, { records: listUserRsvpRecords(repo) });
      }
      if (repo !== SCENE_DID) return json(res, 400, { error: "RepoNotFound" });
      const rows = [...REPO_RECORDS.values()];
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const page = rows.slice(from, from + 5);
      return json(res, 200, { records: page, ...(page.length ? { cursor: String(from + page.length) } : {}) });
    }

    case "com.atproto.repo.getRecord": {
      const row = REPO_RECORDS.get(url.searchParams.get("rkey") ?? "");
      if (url.searchParams.get("repo") !== SCENE_DID || !row) return json(res, 400, { error: "RecordNotFound" });
      return json(res, 200, row);
    }

    case "com.atproto.repo.putRecord": {
      if (!user) return json(res, 401, { error: "AuthMissing", message: "Authentication Required" });
      const input = await readBody(req);
      if (input.repo !== user.did) return json(res, 403, { error: "Forbidden" });
      const collection = String(input.collection ?? "");
      const rkey = String(input.rkey ?? nextTid());
      const record = input.record ?? {};
      const uri = `at://${user.did}/${collection}/${rkey}`;
      const cid = `bafyrsvp${rkey}`;
      if (collection === "community.lexicon.calendar.rsvp") {
        let map = userRsvps.get(user.did);
        if (!map) { map = new Map(); userRsvps.set(user.did, map); }
        map.set(rkey, { uri, cid, value: record });
        const subjectUri = String(record?.subject?.uri ?? "");
        const m = /\/community\.lexicon\.calendar\.event\/([^/]+)$/.exec(subjectUri);
        if (m) {
          const eventRkey = m[1];
          const seats = attendance.get(eventRkey);
          if (seats) {
            const key = `${user.did}|${eventRkey}`;
            const before = mySeats.get(key) ?? null;
            const status = String(record?.status ?? "");
            let nextState = "none";
            if (status.endsWith("#going")) nextState = seats.attendance === "approval" ? "requested" : "confirmed";
            if (before === "confirmed") seats.confirmed = Math.max(0, seats.confirmed - 1);
            if (before === "requested") seats.requested = Math.max(0, seats.requested - 1);
            if (nextState === "confirmed") seats.confirmed += 1;
            if (nextState === "requested") seats.requested += 1;
            if (nextState === "none") mySeats.delete(key);
            else mySeats.set(key, nextState);
          }
        }
      }
      return json(res, 200, { uri, cid });
    }

    case "pub.techne.draft.sync.indexRecord": {
      return json(res, 200, { ok: true });
    }

    case "social.scenius.getEvents": {
      const rows = [...events.values()].map((e) => ({ ...e, hostName: "COhere Boulder" }));
      return json(res, 200, { scene: SCENE_DID, events: rows });
    }

    case "social.scenius.getEvent": {
      const m = /\/community\.lexicon\.calendar\.event\/(.+)$/.exec(url.searchParams.get("uri") ?? "");
      const row = m ? events.get(m[1]) : undefined;
      if (!row) return json(res, 404, { error: "NotFound", message: "no such event" });
      return json(res, 200, { ...row, cid: row.cid ?? `bafymock${m[1]}`, visibility: "public", hostName: "COhere Boulder" });
    }

    case "social.scenius.getEventAttendance": {
      const rkey = url.searchParams.get("eventRkey") ?? "";
      const seats = attendance.get(rkey);
      if (!seats) return json(res, 404, { error: "NotFound", message: "no such event" });
      return json(res, 200, { ...seats, guests: guestsFor(rkey, seats.guests ?? []), mySeat: null });
    }

    case "social.scenius.getSceneMembers": {
      const viewerMembers = [...members.values()];
      const pageSize = Number(process.env.MOCK_ROSTER_PAGE_SIZE) || 0;
      if (pageSize > 0) {
        const start = Number(url.searchParams.get("cursor") ?? 0) || 0;
        const slice = viewerMembers.slice(start, start + pageSize);
        const next = start + pageSize < viewerMembers.length ? String(start + pageSize) : undefined;
        return json(res, 200, { members: slice, steward: asService, ...(next ? { cursor: next } : {}) });
      }
      return json(res, 200, { members: viewerMembers, steward: asService });
    }

    case "social.scenius.setMembership": {
      if (!asService) return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      const input = await readBody(req);
      const existing = members.get(input.member);
      if (!existing && process.env.MOCK_SETMEMBERSHIP_ADDS === "1" && typeof input.member === "string") {
        const known = findAccountByDid(input.member);
        members.set(input.member, { did: input.member, handle: known?.handle ?? null, kind: "person", name: null, role: input.role });
        return json(res, 200, { ok: true, role: input.role });
      }
      if (!existing) return json(res, 404, { error: "NotFound", message: "that person is not a member" });
      members.set(input.member, { ...existing, role: input.role });
      return json(res, 200, { ok: true, role: input.role });
    }

    case "social.scenius.revokeMembership": {
      if (!asService) return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      const input = await readBody(req);
      if (!members.has(input.member)) return json(res, 404, { error: "NotFound", message: "that person is not a member" });
      members.delete(input.member);
      return json(res, 200, { ok: true });
    }

    case "social.scenius.proposeInvite": {
      if (!asService) return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      const input = await readBody(req);
      if (!String(input.inviteeEmail ?? "").includes("@")) {
        return json(res, 400, { error: "InvalidRequest", message: "an invite needs an email address" });
      }
      lastInvite = { email: input.inviteeEmail, confersRole: input.confersRole, origin: input.origin };
      return json(res, 200, { status: "sent", placeholderId: "x", token: "mock-invite-token" });
    }

    case "social.scenius.listCirclePosts": {
      const person = circleSubject(req, res, url);
      if (!person) return;
      const tag = url.searchParams.get("tag");
      const subject = url.searchParams.get("subject");
      const root = url.searchParams.get("root");
      const matching = readableCirclePosts(person).filter(
        (p) =>
          (!tag || (p.record.tags ?? []).includes(tag)) &&
          (!subject || p.record.subject?.uri === subject) &&
          (!root || p.record.reply?.root?.uri === root),
      );
      return json(res, 200, pageOf(matching, url));
    }

    case "social.scenius.getCircleThread": {
      const person = circleSubject(req, res, url);
      if (!person) return;
      const root = url.searchParams.get("root");
      const readable = readableCirclePosts(person);
      if (!readable.some((p) => p.uri === root && !p.record.reply)) {
        return json(res, 404, { error: "NotFound", message: "no readable root post in that collective" });
      }
      return json(res, 200, pageOf(readable.filter((p) => p.uri === root || p.record.reply?.root?.uri === root), url));
    }

    case "social.scenius.createCirclePost": {
      const person = dpopSession(req);
      if (!person || asService) return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      const input = await readBody(req);
      if (input.collective !== SCENE_DID) return json(res, 400, { error: "InvalidRequest", message: "collective is not a known circle" });
      const post = input.post;
      if (!post || typeof post !== "object") return json(res, 400, { error: "InvalidRequest", message: "post is required" });
      const unknown = Object.keys(post).find((k) => !POST_FIELDS.has(k));
      if (unknown) return json(res, 400, { error: "InvalidRequest", message: `unknown field ${unknown}` });
      if (typeof post.text !== "string" || !post.text.trim()) return json(res, 400, { error: "InvalidRequest", message: "text must not be empty" });
      if (Array.from(post.text).length > 20000) return json(res, 400, { error: "InvalidRequest", message: "text is too long" });
      if (post.reply && !circlePosts.has(post.reply.root?.uri)) {
        return json(res, 400, { error: "InvalidRequest", message: "reply root must be a readable post in this collective" });
      }
      if (post.reply && circlePosts.get(post.reply.root.uri).record.reply) {
        return json(res, 400, { error: "InvalidRequest", message: "root must really be a root" });
      }
      const rkey = nextTid();
      const uri = `at://${person.did}/${POST_COLLECTION}/${rkey}`;
      circlePosts.set(uri, {
        uri, cid: `bafy${rkey}`, author: person.did, spaceUri: `at://${person.did}/coop.lexicon.space.circle/${SCENE_DID}`,
        record: { ...post, createdAt: post.createdAt ?? new Date().toISOString() },
      });
      return json(res, 200, { uri, cid: `bafy${rkey}` });
    }

    case "social.scenius.deleteCirclePost": {
      const person = dpopSession(req);
      if (!person || asService) return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      const input = await readBody(req);
      if (input.collective !== SCENE_DID) return json(res, 400, { error: "InvalidRequest", message: "collective is not a known circle" });
      const uri = `at://${person.did}/${POST_COLLECTION}/${input.rkey}`;
      return json(res, 200, { deleted: circlePosts.delete(uri) });
    }

    case "social.scenius.listCircleProfiles": {
      const person = circleSubject(req, res, url);
      if (!person) return;
      if (!members.has(person.did)) return json(res, 200, { records: [] });
      const rows = [];
      for (const did of members.keys()) {
        const own = circleProfiles.get(did);
        if (own) rows.push(own);
        else if (publicProfiles.has(did)) {
          rows.push({
            uri: `at://${did}/coop.lexicon.profile/self`, cid: `bafypublic${did.slice(-6)}`, author: did,
            record: publicProfiles.get(did), profileSource: "publicFallback",
          });
        }
      }
      return json(res, 200, pageOf(rows, url));
    }

    case "social.scenius.putCircleProfile": {
      const person = dpopSession(req);
      if (!person || asService) return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      const input = await readBody(req);
      if (input.collective !== SCENE_DID) return json(res, 400, { error: "InvalidRequest", message: "collective is not a known circle" });
      const profile = input.profile;
      if (!profile || typeof profile !== "object") return json(res, 400, { error: "InvalidRequest", message: "profile is required" });
      const unknown = Object.keys(profile).find((k) => !PROFILE_FIELDS.has(k));
      if (unknown) return json(res, 400, { error: "InvalidRequest", message: `unknown field ${unknown}` });
      if (profile.displayName && Array.from(profile.displayName).length > 64) return json(res, 400, { error: "InvalidRequest", message: "displayName too long" });
      if (profile.bio && Array.from(profile.bio).length > 256) return json(res, 400, { error: "InvalidRequest", message: "bio too long" });
      if (profile.links && profile.links.length > 10) return json(res, 400, { error: "InvalidRequest", message: "too many links" });
      const uri = `at://${person.did}/coop.lexicon.profile/${SCENE_DID}`;
      circleProfiles.set(person.did, {
        uri, cid: `bafyprofile${person.did.slice(-6)}${Date.now().toString(36)}`, author: person.did,
        spaceUri: `at://${person.did}/coop.lexicon.space.circle/${SCENE_DID}`, profileSource: "contextual",
        record: { ...profile, createdAt: profile.createdAt ?? new Date().toISOString() },
      });
      return json(res, 200, { uri, cid: circleProfiles.get(person.did).cid });
    }

    case "social.scenius.deleteCircleProfile": {
      const person = dpopSession(req);
      if (!person || asService) return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      const input = await readBody(req);
      if (input.collective !== SCENE_DID) return json(res, 400, { error: "InvalidRequest", message: "collective is not a known circle" });
      return json(res, 200, { deleted: circleProfiles.delete(person.did) });
    }

    case "social.scenius.createEvent":
    case "social.scenius.updateEvent": {
      if (!user && !asService) {
        return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      }
      const input = await readBody(req);
      if (!asService && user && members.get(user.did)?.role === "member" && input.authority === SCENE_DID) {
        return json(res, 403, { error: "Forbidden", message: "only a Builder of the collective may create an event" });
      }
      if (String(input.name ?? "").includes("forbidden")) {
        return json(res, 403, { error: "Forbidden", message: "only a Builder of the collective may edit an event" });
      }
      events.set(input.rkey, recordFromInput(input.rkey, input));
      const seats = attendance.get(input.rkey) ?? {
        confirmed: 0, waitlisted: 0, requested: 0, guests: [],
      };
      attendance.set(input.rkey, {
        ...seats,
        maxAttendees: input.maxAttendees ?? null,
        attendance: input.attendance ?? seats.attendance ?? "open",
      });
      return json(res, 200, {
        eventUri: `at://${input.authority ?? USER_DID}/community.lexicon.calendar.event/${input.rkey}`,
        eventCid: `bafymock${input.rkey}`,
        audience: "public",
        visibility: "public",
      });
    }

    case "social.scenius.deleteEvent": {
      if (!user && !asService) {
        return json(res, 401, { error: "AuthRequired", message: "sign in first" });
      }
      const input = await readBody(req);
      events.delete(input.rkey);
      attendance.delete(input.rkey);
      return json(res, 200, { deleted: true });
    }

    // ------------------------------------------------------------ peepholes

    case "/__setRole": {
      const did = url.searchParams.get("did") ?? "";
      const role = url.searchParams.get("role") ?? "";
      const existing = members.get(did);
      if (!existing) return json(res, 404, { error: "NotFound" });
      if (role === "none") members.delete(did);
      else members.set(did, { ...existing, role });
      return json(res, 200, { ok: true });
    }

    case "/__expire": {
      const raw = url.searchParams.get("did") || url.searchParams.get("token") || "";
      const did = PERSONA_ALIASES[raw] ?? findAccountByHint(raw)?.did ?? raw;
      if (url.searchParams.get("on") === "0") expiredDids.delete(did);
      else if (did) expiredDids.add(did);
      return json(res, 200, { ok: true, did });
    }

    case "/__sawCookies": {
      return json(res, 200, { cookies: sawCookies });
    }

    case "/__lastInvite": {
      return json(res, 200, lastInvite ?? {});
    }

    default:
      return json(res, 404, { error: "NotFound" });
  }
});

server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Techne/regenOS mock listening on ${BASE} (scene ${SCENE_DID})`);
});
