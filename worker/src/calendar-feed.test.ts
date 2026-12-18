import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A working edge cache: calendar-feed.ts reads caches.default when it loads.
const store = vi.hoisted(() => {
  const cache = new Map<string, Response>();
  vi.stubGlobal("caches", {
    default: {
      match: async (req: Request) => cache.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => { cache.set(req.url, res); },
      delete: async (req: Request) => cache.delete(req.url),
    },
  });
  return cache;
});

import { buildCalendarFeed, handleCalendarFeed } from "./calendar-feed";
import type { CommunityEvent } from "./events";

const SCENE = "did:plc:w54s52ycbw5lreyhlzexredb";
const env = {
  REGENOS_BASE_URL: "https://scenius.social",
  REGENOS_COLLECTIVE_DID: SCENE,
  REGENOS_PDS_URL: "https://pds.techne.town",
  REGENOS_PDS_DID: SCENE,
  PUBLIC_BASE_URL: "https://cohereboulder.org",
};

const UPCOMING_ROWS = [
  {
    uri: `at://${SCENE}/community.lexicon.calendar.event/ev-test`,
    value: {
      name: "TEST",
      startsAt: "2027-10-18T18:00:00.000Z",
      endsAt: "2027-10-18T19:00:00.000Z",
      createdAt: "2027-10-01T00:00:00.000Z",
    },
  },
  {
    uri: `at://${SCENE}/community.lexicon.calendar.event/ev-2`,
    value: {
      name: "Honoring Water",
      description: "Bring a cup & a friend; tea, snacks, and stories.\nMeet by the bridge.",
      startsAt: "2027-10-18T18:00:00.000Z",
      endsAt: "2027-10-18T19:30:00.000Z",
      createdAt: "2027-10-01T00:00:00.000Z",
      locations: [
        {
          $type: "community.lexicon.location.address",
          name: "Boulder Creek Path",
          street: "1300 Canyon Blvd",
          locality: "Boulder",
          region: "CO",
          postalCode: "80302",
        },
      ],
    },
  },
  {
    uri: `at://${SCENE}/community.lexicon.calendar.event/ev-3`,
    value: {
      name: "TEST circle",
      startsAt: "2027-10-19T18:00:00.000Z",
      createdAt: "2027-10-01T00:00:00.000Z",
    },
  },
];

const PAST_REPO_RECORDS = [
  {
    uri: `at://${SCENE}/community.lexicon.calendar.event/ev-past-test`,
    value: {
      name: "TEST",
      startsAt: "2026-10-16T21:36:00.000Z",
      endsAt: "2026-10-16T21:46:00.000Z",
    },
  },
  {
    uri: `at://${SCENE}/community.lexicon.calendar.event/ev-past-1`,
    value: {
      name: "Opening Invocation",
      description: "Gathering to open COhere.",
      startsAt: "2026-10-15T23:30:00.000Z",
      endsAt: "2026-10-16T02:30:00.000Z",
      locations: [
        {
          $type: "community.lexicon.location.address",
          name: "The Grange",
          locality: "Boulder",
          region: "CO",
        },
      ],
    },
  },
  {
    uri: `at://${SCENE}/community.lexicon.calendar.event/ev-past-cancelled`,
    value: {
      name: "Cancelled Picnic",
      status: "community.lexicon.calendar.event#cancelled",
      startsAt: "2026-10-17T18:00:00.000Z",
      endsAt: "2026-10-17T20:00:00.000Z",
    },
  },
];

let calls: string[];
let getEventsHandler: () => Response | Promise<Response>;
let listRecordsHandler: () => Response | Promise<Response>;

beforeEach(() => {
  store.clear();
  calls = [];
  getEventsHandler = () => Response.json({ events: UPCOMING_ROWS });
  listRecordsHandler = () => Response.json({ records: PAST_REPO_RECORDS });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/xrpc/social.scenius.getEvents")) return getEventsHandler();
      if (url.includes("/xrpc/com.atproto.repo.listRecords")) return listRecordsHandler();
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const get = (method = "GET", headers?: Record<string, string>) =>
  handleCalendarFeed(new Request("https://cohereboulder.org/calendar.ics", { method, headers }), env);

describe("buildCalendarFeed", () => {
  it("generates valid RFC 5545 calendar with CRLF, refresh hints, escaped text, 75-octet folding, and stable UIDs/URLs", () => {
    const events: CommunityEvent[] = [
      {
        did: SCENE,
        rkey: "ev-test",
        name: "TEST",
        imageUrl: null,
        startsAt: "2027-10-18T18:00:00.000Z",
        endsAt: "2027-10-18T19:00:00.000Z",
        description: null,
        status: "scheduled",
        mode: "inperson",
        location: null,
      },
      {
        did: SCENE,
        rkey: "ev-water",
        name: "Honoring Water, Creek; Path",
        imageUrl: null,
        startsAt: "2027-10-18T18:00:00.000Z",
        endsAt: "2027-10-18T19:30:00.000Z",
        description: `${"Bring a cup & a friend. Té y café. ".repeat(6)}\nMeet by the bridge.`,
        status: "scheduled",
        mode: "inperson",
        location: { name: "Boulder Creek Path", street: "1300 Canyon Blvd", locality: "Boulder", region: "CO", postalCode: "80302" },
      },
      {
        did: SCENE,
        rkey: "ev-noend",
        name: "TEST circle",
        imageUrl: null,
        startsAt: "2027-10-19T18:00:00.000Z",
        endsAt: null,
        description: null,
        status: null,
        mode: null,
        location: null,
      },
      {
        did: SCENE,
        rkey: "ev-undated",
        name: "Undated event",
        imageUrl: null,
        startsAt: null,
        endsAt: null,
        description: null,
        status: null,
        mode: null,
        location: null,
      },
    ];

    const out = buildCalendarFeed(events, "https://cohereboulder.org");
    expect(out.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(out.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(out.split("\r\n").every((line) => !line.includes("\n"))).toBe(true);
    for (const line of out.split("\r\n")) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    }
    const unfolded = out.replace(/\r\n /g, "");
    expect(unfolded).toContain("X-PUBLISHED-TTL:PT1H\r\n");
    expect(unfolded).toContain("REFRESH-INTERVAL;VALUE=DURATION:PT1H\r\n");
    expect(unfolded.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(unfolded).not.toContain("SUMMARY:TEST\r\n");
    expect(unfolded).toContain(`UID:${SCENE}/ev-water@cohereboulder.org\r\n`);
    expect(unfolded).toContain("DTSTART:20271018T180000Z\r\n");
    expect(unfolded).toContain("DTEND:20271018T193000Z\r\n");
    expect(unfolded).toContain("SUMMARY:Honoring Water\\, Creek\\; Path\r\n");
    expect(unfolded).toContain("LOCATION:Boulder Creek Path\\, 1300 Canyon Blvd\\, Boulder\\, CO 80302\r\n");
    expect(unfolded).toContain(`URL:https://cohereboulder.org/events/${encodeURIComponent(SCENE)}/ev-water\r\n`);
    expect(unfolded).toContain("\\nMeet by the bridge.\r\n");
    // Missing endsAt defaults to +1 hour
    expect(unfolded).toContain("SUMMARY:TEST circle\r\n");
    expect(unfolded).toContain("DTSTART:20271019T180000Z\r\n");
    expect(unfolded).toContain("DTEND:20271019T190000Z\r\n");
  });
});

describe("GET /calendar.ics", () => {
  it("generates RFC 5545 feed from COhere events without calling upstream /scenes/.../calendar.ics", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.includes("/calendar.ics"))).toBe(false);
    expect(calls.some((c) => c.includes("/xrpc/social.scenius.getEvents"))).toBe(true);
    expect(res.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=900");
    expect(res.headers.get("content-disposition")).toBe('inline; filename="cohere-boulder.ics"');
    expect(res.headers.get("etag")).toMatch(/^"[a-f0-9]+"$/);
    const body = await res.text();
    const unfolded = body.replace(/\r\n /g, "");
    expect(unfolded).toContain("SUMMARY:Honoring Water\r\n");
    expect(unfolded).toContain("SUMMARY:TEST circle\r\n");
    expect(unfolded).not.toMatch(/^SUMMARY:TEST\r$/m);
    // Ended events stay in the feed next to upcoming ones, so subscribers never lose them.
    expect(unfolded).toContain("SUMMARY:Opening Invocation\r\n");
    expect(unfolded).not.toContain("Cancelled Picnic");
    expect(unfolded.match(/BEGIN:VEVENT/g)).toHaveLength(3);
  });

  it("serves the upcoming events with no PDS configured, and 502s when the PDS read fails", async () => {
    const noPds = await handleCalendarFeed(new Request("https://cohereboulder.org/calendar.ics?x=1"), { ...env, REGENOS_PDS_URL: undefined });
    expect(noPds.status).toBe(200);
    store.clear();
    listRecordsHandler = () => new Response("down", { status: 503 });
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("serves past archive events from PDS when no upcoming events exist, excluding TEST and cancelled", async () => {
    getEventsHandler = () => Response.json({ events: [] });
    const res = await get();
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.includes("/xrpc/com.atproto.repo.listRecords"))).toBe(true);
    const unfolded = (await res.text()).replace(/\r\n /g, "");
    expect(unfolded.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(unfolded).toContain("SUMMARY:Opening Invocation\r\n");
    expect(unfolded).not.toContain("SUMMARY:TEST\r\n");
    expect(unfolded).not.toContain("Cancelled Picnic");
  });

  it("serves edge-cached response and honors If-None-Match with 304", async () => {
    const first = await get();
    const etag = first.headers.get("etag")!;
    const fetchesForFirst = calls.length;
    const second = await get();
    expect(calls).toHaveLength(fetchesForFirst);
    expect(await second.text()).toContain("SUMMARY:Honoring Water");

    const notModified = await get("GET", { "If-None-Match": etag });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(await notModified.text()).toBe("");
  });

  it("answers HEAD with headers and no body", async () => {
    const res = await get("HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(res.headers.get("etag")).toBeTruthy();
    expect(await res.text()).toBe("");
  });

  it("returns uncached 502 when events loader fails so calendar apps keep their cached copy", async () => {
    for (const failing of [
      () => new Response("down", { status: 503 }),
      () => Promise.reject(new Error("timeout")),
    ]) {
      getEventsHandler = failing;
      const res = await get();
      expect(res.status).toBe(502);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(store.size).toBe(0);
    getEventsHandler = () => Response.json({ events: UPCOMING_ROWS });
    expect((await get()).status).toBe(200);
  });

  it("returns 404 when no scene is configured", async () => {
    const res = await handleCalendarFeed(new Request("https://cohereboulder.org/calendar.ics"), {
      REGENOS_BASE_URL: "https://scenius.social",
    });
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});
