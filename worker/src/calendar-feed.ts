// GET /calendar.ics: the community calendar as a subscribable RFC 5545 feed,
// generated directly by this Worker from COhere's events loader (worker/src/events.ts).
//
// Replaces the retired upstream proxy to scenius.social/scenes/<did>/calendar.ics.
// Upcoming events plus the collective's ended ones (so subscribers keep past events),
// drops "TEST", cancelled and postponed events, and serves with a 15-minute edge cache + ETag.

import { icsEscape, icsJoin, icsTime } from "../../src/lib/icsCore";
import { isTestRecord, loadFeedEvents, type CommunityEvent, type EventLocation, type EventsEnv } from "./events";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const CALENDAR_FEED_PATH = "/calendar.ics";
const CACHE_SECONDS = 900;
const DEFAULT_DURATION_MS = 60 * 60 * 1000;

const edgeCache = (caches as unknown as { default: Cache }).default;

export const feedHeaders = (etag?: string): Record<string, string> => ({
  "Content-Type": "text/calendar; charset=utf-8",
  "Content-Disposition": 'inline; filename="cohere-boulder.ics"',
  "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
  "X-Content-Type-Options": "nosniff",
  ...(etag ? { ETag: etag } : {}),
});

function formatLocation(loc: EventLocation | null): string {
  if (!loc) return "";
  const cityState = [loc.locality?.trim(), loc.region?.trim()].filter(Boolean).join(", ");
  const cityZip = [cityState, loc.postalCode?.trim()].filter(Boolean).join(" ");
  return [loc.name?.trim(), loc.street?.trim(), cityZip].filter(Boolean).join(", ");
}

/**
 * Build a valid RFC 5545 calendar document from COhere events.
 * Excludes undated events and events titled TEST; folds lines to <=75 octets with CRLF.
 */
export function buildCalendarFeed(events: CommunityEvent[], baseUrl: string): string {
  const origin = baseUrl.replace(/\/+$/, "");
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//cohereboulder.org//calendar//EN",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:COhere Boulder",
    "X-WR-TIMEZONE:America/Denver",
    "X-PUBLISHED-TTL:PT1H",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
  ];

  for (const event of events) {
    if (!event.startsAt || isTestRecord(event.name)) continue;
    const startMs = Date.parse(event.startsAt);
    if (Number.isNaN(startMs)) continue;
    const parsedEnd = event.endsAt ? Date.parse(event.endsAt) : NaN;
    const endMs = !Number.isNaN(parsedEnd) && parsedEnd >= startMs ? parsedEnd : startMs + DEFAULT_DURATION_MS;
    const dtStart = icsTime(new Date(startMs).toISOString());
    const dtEnd = icsTime(new Date(endMs).toISOString());
    const location = formatLocation(event.location);
    const eventUrl = `${origin}/events/${encodeURIComponent(event.did)}/${encodeURIComponent(event.rkey)}`;

    lines.push(
      "BEGIN:VEVENT",
      `UID:${event.did}/${event.rkey}@cohereboulder.org`,
      `DTSTAMP:${dtStart}`,
      `DTSTART:${dtStart}`,
      `DTEND:${dtEnd}`,
      `SUMMARY:${icsEscape(event.name)}`,
    );
    if (event.description?.trim()) lines.push(`DESCRIPTION:${icsEscape(event.description.trim())}`);
    if (location) lines.push(`LOCATION:${icsEscape(location)}`);
    lines.push(`URL:${eventUrl}`);
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return icsJoin(lines);
}

function etagMatches(header: string | null, etag: string | null): boolean {
  if (!header || !etag) return false;
  return header
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .some((candidate) => candidate === "*" || candidate === etag.replace(/^W\//, ""));
}

function respondFor(request: Request, response: Response): Response {
  const etag = response.headers.get("ETag");
  if (etagMatches(request.headers.get("If-None-Match"), etag)) {
    const headers = new Headers();
    for (const name of ["ETag", "Cache-Control", "Content-Type", "Content-Disposition", "X-Content-Type-Options"]) {
      const value = response.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") {
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
}

export async function handleCalendarFeed(request: Request, env: EventsEnv): Promise<Response> {
  const cacheKey = new Request(new URL(CALENDAR_FEED_PATH, request.url).toString());
  const cached = await edgeCache.match(cacheKey);
  if (cached) return respondFor(request, cached);

  const loaded = await loadFeedEvents(env);
  if (loaded.status === "unconfigured") {
    return new Response("No calendar is configured.", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  // A calendar app that gets an error keeps the copy it has, which beats an empty calendar.
  if (loaded.status === "unavailable") {
    return new Response("The calendar is unavailable right now.", {
      status: 502,
      headers: { "Cache-Control": "no-store", "Retry-After": "300" },
    });
  }

  const baseUrl = env.PUBLIC_BASE_URL?.trim() || new URL(request.url).origin;
  const body = buildCalendarFeed(loaded.events, baseUrl);
  const etag = `"${(await sha256Hex(body)).slice(0, 24)}"`;
  const response = new Response(body, { headers: feedHeaders(etag) });
  await edgeCache.put(cacheKey, response.clone()).catch(() => {});
  return respondFor(request, response);
}
