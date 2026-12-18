// The Techne / COhere account lane — session, roster, RSVP, and sign-out.
//
// Everything here talks to OUR OWN Worker's /xrpc and /techne/* endpoints
// (worker/src/techne-oauth.ts and worker/src/regenos-auth.ts), never to Techne
// or regenOS directly. The session cookie (`__Host-cohere_techne`) is HttpOnly
// and rides along on its own; no browser code ever sees or stores an OAuth token.
//
// The whole lane is inert until the Worker's REGENOS_LOGIN_ENABLED flag is
// "true" — /api/config (fetchSiteConfig) is how the SPA finds out, and every
// hook and component gates on it.

import { API_BASE } from "./api";
import type { SceneRoster } from "./hostAccess";

/** What /api/config says about this deployment. */
export interface SiteConfig {
  regenosLoginEnabled: boolean;
  /** The COhere collective's DID — the authority new events are created under. */
  collectiveDid: string | null;
}

export async function fetchSiteConfig(): Promise<SiteConfig> {
  const res = await fetch(`${API_BASE}/api/config`);
  if (!res.ok) throw new Error(`/api/config answered ${res.status}`);
  const data = (await res.json()) as { regenosLoginEnabled?: boolean; collectiveDid?: string | null };
  return {
    regenosLoginEnabled: data.regenosLoginEnabled === true,
    collectiveDid: typeof data.collectiveDid === "string" ? data.collectiveDid : null,
  };
}

/** An upstream XRPC failure, with enough shape to say something useful. */
export class XrpcError extends Error {
  status: number;
  code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** True when an upstream circle/write endpoint refused our OAuth scope (403 ScopeUnavailable). */
export function isScopeUnavailable(err: unknown): boolean {
  return err instanceof XrpcError && err.code === "ScopeUnavailable";
}

/**
 * One human sentence for a failed event write; the raw upstream message when
 * it has one. A 403/401 is the standing problem (creating under the collective
 * needs Builder+ there), so it gets the "ask the organizers" copy.
 */
export function describeWriteError(err: unknown, tr: (path: string) => string): string {
  if (err instanceof XrpcError) {
    if (err.code === "ScopeUnavailable") return tr("members.scopeUnavailable");
    if (err.status === 403 || err.status === 401) return tr("calendar.host.notAllowed");
    if (err.status === 502) return tr("calendar.host.unreachable");
    return err.message || tr("calendar.host.genericError");
  }
  return tr("calendar.host.genericError");
}

async function throwXrpcError(res: Response): Promise<never> {
  const body = (await res.json().catch(() => null)) as {
    error?: string;
    message?: string;
  } | null;
  throw new XrpcError(
    res.status,
    body?.error ?? null,
    body?.message || body?.error || `regenOS answered ${res.status}`,
  );
}

export async function xrpcGet<T>(nsid: string, params?: Record<string, string>): Promise<T> {
  const query = params ? `?${new URLSearchParams(params)}` : "";
  const res = await fetch(`${API_BASE}/xrpc/${nsid}${query}`, { cache: "no-store" });
  if (!res.ok) await throwXrpcError(res);
  return res.json() as Promise<T>;
}

export async function xrpcPost<T>(nsid: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}/xrpc/${nsid}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) await throwXrpcError(res);
  return res.json() as Promise<T>;
}

// ------------------------------------------------------------------- session

/** Who this browser is on regenOS. Anonymous callers get `{}` upstream → both null. */
export interface RegenosSession {
  did: string | null;
  handle: string | null;
}

export async function fetchRegenosSession(): Promise<RegenosSession> {
  const data = await xrpcGet<{ did?: string; handle?: string }>("social.scenius.getSession");
  return {
    did: typeof data.did === "string" ? data.did : null,
    handle: typeof data.handle === "string" ? data.handle : null,
  };
}

export async function fetchSceneRoster(sceneDid: string): Promise<SceneRoster> {
  const data = await xrpcGet<Partial<SceneRoster>>("social.scenius.getSceneMembers", { scene: sceneDid });
  return {
    members: Array.isArray(data.members) ? data.members : [],
    steward: data.steward === true,
  };
}

export async function signOut(): Promise<void> {
  const res = await fetch(`${API_BASE}/techne/signout`, {
    method: "POST",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) await throwXrpcError(res);
}

// ---------------------------------------------------------------------- RSVP

/**
 * The signed-in visitor's own seat on one event, from getEventAttendance's
 * `mySeat` ("confirmed" | "waitlisted" | "requested" | "declined" | null), plus
 * the event's attendance mode, which the rsvp call must echo back.
 */
export interface MySeat {
  seat: string | null;
  attendance: "open" | "approval";
}

export async function fetchMySeat(eventDid: string, eventRkey: string): Promise<MySeat> {
  const data = await xrpcGet<{ mySeat?: string | null; attendance?: string }>(
    "social.scenius.getEventAttendance",
    { eventDid, eventRkey },
  );
  return {
    seat: typeof data.mySeat === "string" ? data.mySeat : null,
    attendance: data.attendance === "open" ? "open" : "approval",
  };
}

/**
 * RSVP as the signed-in regenOS user. regenOS derives the seat itself (an
 * approval-only event lands as "requested") and ignores the `attendance` we
 * send; `notgoing` withdraws. Returns the resulting seat state.
 */
export async function rsvpOnRegenos(
  eventDid: string,
  eventRkey: string,
  intent: "going" | "notgoing",
  attendance: "open" | "approval",
): Promise<string> {
  const data = await xrpcPost<{ state?: string }>("social.scenius.rsvp", {
    eventDid,
    eventRkey,
    intent,
    attendance,
    audience: "public",
  });
  return typeof data.state === "string" ? data.state : "none";
}
