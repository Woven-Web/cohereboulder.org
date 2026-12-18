import { companionRoute, runCompanionCron, type CompanionEnv } from "./companion";
import { handleNotify, type NotifyRouteEnv } from "./notify";
import { runNotifyCron, type NotifyEnv } from "./notify-send";
import { handleHarvests, type HarvestEnv } from "./harvest";
// COhere member API + admin portal.
//
// Public:  POST /                        legacy "stay in the loop" capture (email + honeypot)
//          POST /api/submit/:formSlug    generic form submission, answers stored as JSON
//          GET  /media/newsletter/:name   an image in a newsletter (newsletter-images.ts)
// Admin:   GET  /admin                   portal UI (asks for the admin key, keeps it in sessionStorage)
//          GET  /api/admin/*             JSON behind the admin session cookie
//          /api/admin/events*            the community calendar, written as the site's regenOS identity
//          /api/admin/access*            who may add and edit events on it
//
// People persist across years; each year's questions live in `forms` as data and
// each person's answers live in `submissions` as JSON. See schema.sql.

import { crossSiteRefusal, refuseCrossSiteWrite } from "./csrf";
import { handleAdminEventImage, handleEventImage } from "./event-images";
import { handleMyRegistration, readRegistrant } from "./registration";
import { handleAdminFunnel, handleFunnelEvent, recordSubmitted } from "./funnel";
import { handleAdminBoard, handleCreateReport } from "./board";
import { handleMemberProfileExtras, handleMyProfileExtras } from "./profile-extras";
import { handleMemberRsvps, handleMyRsvps, handleMyRsvpVisibility } from "./rsvp-visibility";
import { ADMIN_PAGE } from "./admin-page";
import { handleMe } from "./me";
import {
  canManageAccess,
  emailLoginEnabled,
  notOrganizerPage,
  resolveAdminAccess,
  sessionMailbox,
  signInUnavailablePage,
  type AdminAccess,
  type AdminGateEnv,
} from "./admin-gate";
import { CALENDAR_FEED_PATH, handleCalendarFeed } from "./calendar-feed";
import { handleEventDetailWithArchive, handleEventsList, type EventsEnv } from "./events";
import { decorateAssetResponse, handleSitemap } from "./seo";
import { handleXrpcProxy, hasSessionCookie, isRegenosLoginEnabled, type RegenosAuthEnv } from "./regenos-auth";
import { handleTechneOAuth, type TechneOAuthEnv } from "./techne-oauth";
// --- admin event + access management (feat/admin-events-access) ---
import {
  handleAdminAccessInvite,
  handleAdminAccessList,
  handleAdminAccessRevoke,
  handleAdminAccessRole,
  handleAdminEventAttendance,
  handleAdminEventCreate,
  handleAdminEventDelete,
  handleAdminEventUpdate,
  handleAdminEventsList,
  type RegenosServiceEnv,
} from "./regenos-service";
// --- end admin event + access management ---
// --- event proposals: accountless propose + admin approval queue (feat/event-proposals) ---
import {
  handleAdminProposalApprove,
  handleAdminProposalReject,
  handleAdminProposalsList,
  handleProposeEvent,
  type ProposalsEnv,
} from "./proposals";
// --- end event proposals ---
import {
  handleAdminRsvpCounts,
  handleAdminRsvpList,
  handleCreateRsvp,
  handleRsvpCancel,
  runRsvpCron,
  type RsvpEnv,
} from "./rsvps";
import { routeCheckin, runCheckinRetention, type CheckinEnv } from "./checkins";
import { CHECKIN_PAGE } from "./checkin-page";
import {
  bulkTags,
  handleNewsletterAdmin,
  handleNewsletterCancelLink,
  runNewsletterCron,
  type NewsletterEnv,
} from "./newsletter";
import { handleNewsletterImage, MEDIA_PREFIX as NEWSLETTER_MEDIA_PREFIX } from "./newsletter-images";
import { handleResendWebhook, purgeWebhookEvents, type ResendWebhookEnv } from "./resend-webhook";
import {
  clearedCookie,
  consumeLinkToken,
  endSession,
  mailShell,
  normalizeEmail,
  requestLogin,
  sendMail,
  sessionCookie,
  verifyCode,
  type AuthEnv,
} from "./auth";

interface Env extends CompanionEnv, NotifyEnv, HarvestEnv, AuthEnv, AdminGateEnv, EventsEnv, RegenosAuthEnv, TechneOAuthEnv, RegenosServiceEnv, ProposalsEnv, RsvpEnv, CheckinEnv, NewsletterEnv, ResendWebhookEnv {
  SIGNUPS: KVNamespace;
  cohere: D1Database;
  COHERE_AUTH: KVNamespace;
  /** "true" adds registered, signed-in people to the COhere scene as members (worker/src/registration.ts). Off by default. */
  AUTO_MEMBER_ON_SIGNIN?: string;
  /** The built SPA. The Worker routes first, then falls through to here. */
  ASSETS: { fetch(request: Request): Promise<Response> };
}

const ALLOWED_ORIGINS = new Set([
  "https://cohereboulder.org",
  "https://www.cohereboulder.org",
  "http://localhost:8080",
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Must match the newsletter entry in wrangler.jsonc `triggers.crons`. */
const NEWSLETTER_CRON = "* * * * *";

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin":
      origin && ALLOWED_ORIGINS.has(origin) ? origin : "https://cohereboulder.org",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function json(data: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}

const ACCESS_REFUSED = "Managing who can host is for stewards of the COhere scene.";

/**
 * Forms that are a suggestion box rather than a registration. `submissions`
 * keeps one row per person per form, so a second suggestion from the same
 * email is not stored; the answer says so (`alreadyRegistered`) instead of
 * thanking them for something that was dropped.
 */
const SUGGESTION_FORMS = new Set(["map-suggestion"]);

function str(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

// A form's completion screen is admin-authored JSON rendered on the public
// site, so it is validated on the way in: known string keys only, and the
// link on the same scheme allowlist as the calendar (see events.ts) — a
// javascript: href on the success screen would run script on our origin.
const COMPLETION_KEYS = new Set([
  "title",
  "title_es",
  "body",
  "body_es",
  "link",
  "link_label",
  "link_label_es",
]);

const SAFE_LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** Why a completion object can't be stored, or null if it can. */
function completionProblem(completion: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(completion)) {
    if (!COMPLETION_KEYS.has(key)) return `completion has an unknown key: ${key}`;
    if (typeof value !== "string") return `completion.${key} must be a string`;
  }
  if (typeof completion.link === "string") {
    let scheme: string | null = null;
    try {
      scheme = new URL(completion.link).protocol;
    } catch {
      // unparseable — falls through to the rejection below
    }
    if (!scheme || !SAFE_LINK_SCHEMES.has(scheme)) {
      return "completion.link must be an http, https, or mailto URL";
    }
  }
  return null;
}

/**
 * A malformed completion row must degrade to "no completion screen", never
 * throw — an unguarded JSON.parse here would 500 the registration form for
 * everyone over one bad row.
 */
function parseCompletion(raw: unknown): unknown {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Insert the person if they're new, otherwise fill in any blanks we just
 * learned. Only `owner` (a signed-in submit whose email came from the verified
 * session) may replace a name, phone or orgs already on file — anyone can type
 * any email into a public form. For the owner, a field sent empty (null)
 * clears the column and a field not sent at all (undefined) keeps it.
 */
async function upsertPerson(
  env: Env,
  fields: { email: string; name?: string | null; phone?: string | null; orgs?: string | null; source: string },
  owner = false,
): Promise<string> {
  const now = new Date().toISOString();
  const keep = (column: "name" | "phone" | "orgs") =>
    !owner
      ? `COALESCE(people.${column}, excluded.${column})`
      : fields[column] === undefined
        ? `people.${column}`
        : `excluded.${column}`;
  await env.cohere
    .prepare(
      `INSERT INTO people (id, email, name, phone, orgs, subscribed, unsubscribe_token, source, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, ?8)
       ON CONFLICT(email) DO UPDATE SET
         name       = ${keep("name")},
         phone      = ${keep("phone")},
         orgs       = ${keep("orgs")},
         updated_at = excluded.updated_at`,
    )
    .bind(
      crypto.randomUUID(),
      fields.email,
      fields.name ?? null,
      fields.phone ?? null,
      fields.orgs ?? null,
      crypto.randomUUID(),
      fields.source,
      now,
    )
    .run();

  const row = await env.cohere
    .prepare(`SELECT id FROM people WHERE email = ?1`)
    .bind(fields.email)
    .first<{ id: string }>();
  return row!.id;
}

async function recordSubmission(
  env: Env,
  personId: string,
  formSlug: string,
  event: string | null,
  data: Record<string, unknown>,
): Promise<void> {
  const now = new Date().toISOString();
  await env.cohere
    .prepare(
      `INSERT INTO submissions (id, person_id, form_slug, event, data, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT(person_id, form_slug) DO UPDATE SET
         data       = excluded.data,
         updated_at = excluded.updated_at`,
    )
    .bind(crypto.randomUUID(), personId, formSlug, event, JSON.stringify(data), now)
    .run();
}

/** Store a first submission; false (and nothing written) if one already exists. */
async function recordFirstSubmission(
  env: Env,
  personId: string,
  formSlug: string,
  event: string | null,
  data: Record<string, unknown>,
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await env.cohere
    .prepare(
      `INSERT INTO submissions (id, person_id, form_slug, event, data, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT(person_id, form_slug) DO NOTHING`,
    )
    .bind(crypto.randomUUID(), personId, formSlug, event, JSON.stringify(data), now)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** Plain, self-contained page for the opt-out flow — no site assets involved. */
function unsubscribePage(state: "confirm" | "done" | "unknown", email: string, token = ""): string {
  const body =
    state === "done"
      ? `<h1>You're unsubscribed</h1>
         <p>We won't send any more COhere updates to <b>${escapeHtml(email)}</b>.
         If this was a mistake, just register again and you'll be back on the list.</p>`
      : state === "confirm"
        ? `<h1>Unsubscribe from COhere updates?</h1>
           <p>This stops COhere emails to <b>${escapeHtml(email)}</b>. You can always sign up again later.</p>
           <form method="POST" action="/unsubscribe?token=${encodeURIComponent(token)}">
             <button type="submit">Yes, unsubscribe me</button>
           </form>`
        : `<h1>That link isn't valid</h1>
           <p>It may have already been used, or the address may have been removed.
           Email us and we'll sort it out.</p>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><title>COhere Boulder — email preferences</title>
<style>
  body { margin:0; background:#f4f7f4; color:#1b2430;
         font-family: ui-sans-serif, system-ui, "Segoe UI", Roboto, sans-serif; line-height:1.6; }
  main { max-width:32rem; margin:0 auto; padding:4rem 1.5rem; }
  h1 { font-size:1.5rem; line-height:1.25; margin:0 0 1rem; letter-spacing:-0.02em; }
  p { color:#4a5560; }
  button { font:inherit; cursor:pointer; background:#36558F; color:#fff; border:0;
           border-radius:4px; padding:0.7rem 1.2rem; margin-top:0.5rem; }
  button:hover { opacity:0.92; }
  a { color:#36558F; }
  .brand { font-size:0.72rem; letter-spacing:0.14em; text-transform:uppercase;
           color:#489FB5; margin-bottom:0.5rem; }
</style></head>
<body><main>
  <p class="brand">COhere Boulder</p>
  ${body}
  <p style="margin-top:2rem"><a href="https://cohereboulder.org">Back to cohereboulder.org</a></p>
</main></body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function csvCell(value: unknown): string {
  const s =
    value === null || value === undefined
      ? ""
      : Array.isArray(value)
        ? value.join("; ")
        : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const cors = corsHeaders(request.headers.get("Origin"));
    const url = new URL(request.url);
    const path = url.pathname;

    // The regenOS door is checked before everything, including the OPTIONS
    // handler — "inert when off" means every method on /xrpc/* is a 404, with
    // nothing (not even a preflight 204) hinting the surface exists.
    if (url.pathname === "/api/me") return handleMe(env, request);
    if (url.pathname === "/api/me/registration") return handleMyRegistration(request, env, ctx);

    if (path.startsWith("/techne/")) {
      const oauthRes = await handleTechneOAuth(request, env, url);
      if (oauthRes) return oauthRes;
    }

    if (path === "/xrpc" || path.startsWith("/xrpc/")) {
      return handleXrpcProxy(request, env, url);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // No atproto OAuth callback is implemented here. Do not advertise a
    // discovery document that promises one; custodial email sign-in is separate.
    if (path === "/oauth-client-metadata.json") {
      return json({ error: "not found" }, 404, { "Cache-Control": "no-store" });
    }

    // ---------------------------------------------------------------- admin UI

    if (request.method === "GET" && (path === "/admin" || path === "/admin/")) {
      const access = await resolveAdminAccess(env, request);
      const pageHeaders = {
        "Content-Type": "text/html; charset=utf-8",
        "X-Robots-Tag": "noindex, nofollow",
        "Cache-Control": "no-store",
      };
      if (access.state === "organizer") {
        const mode = access.session.source === "email" ? "email" : "regenos";
        return new Response(ADMIN_PAGE.replace("__ADMIN_LOGIN_MODE__", mode), { headers: pageHeaders });
      }
      if (access.state === "notOrganizer") {
        return new Response(notOrganizerPage(access.handle), { status: 403, headers: pageHeaders });
      }
      // Signed out. Rollback mode keeps the old email-code form on this page.
      if (emailLoginEnabled(env)) {
        return new Response(ADMIN_PAGE.replace("__ADMIN_LOGIN_MODE__", "email"), { headers: pageHeaders });
      }
      if (isRegenosLoginEnabled(env)) {
        return new Response(null, { status: 302, headers: { Location: "/login?returnTo=%2Fadmin", "Cache-Control": "no-store" } });
      }
      return new Response(signInUnavailablePage(), { status: 503, headers: pageHeaders });
    }

    // Door check-in, phone-first (worker/src/checkin-page.ts). The page is
    // static and holds no data; every call it makes goes through the same
    // admin session gate below, and it shows the sign-in link when that 401s.
    if (request.method === "GET" && (path === "/admin/checkin" || path === "/admin/checkin/")) {
      return new Response(CHECKIN_PAGE, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Robots-Tag": "noindex, nofollow",
          "Cache-Control": "no-store",
        },
      });
    }

    // ------------------------------------------------------------------ auth

    if (path.startsWith("/api/auth/")) {
      const secure = url.protocol === "https:";
      const baseUrl = env.PUBLIC_BASE_URL || url.origin;

      // The email-code login is retired behind ADMIN_EMAIL_LOGIN. Off, these
      // three do nothing — no mail is sent and no session is minted.
      if (
        !emailLoginEnabled(env) &&
        ((request.method === "POST" && (path === "/api/auth/request" || path === "/api/auth/verify")) ||
          (request.method === "GET" && path === "/api/auth/callback"))
      ) {
        return json({ error: "Email sign-in is turned off. Sign in with your Techne account." }, 404);
      }

      if (request.method === "POST" && path === "/api/auth/request") {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
        try {
          const result = await requestLogin(env, body.email, clientIp, baseUrl);
          if (!result.ok) return json({ error: result.error }, result.status);
          return json({ ok: true }, 200);
        } catch (error) {
          // Delivery failed — say so plainly rather than a bare 500, since the
          // fix is a configuration one an organizer can act on.
          const detail = error instanceof Error ? error.message : "unknown error";
          console.error("sign-in email failed:", detail);
          return json(
            {
              error:
                detail === "no email transport configured"
                  ? "Sign-in email isn't configured yet. Use the admin key below for now."
                  : "We couldn't send the sign-in email. Try again, or use the admin key below.",
            },
            503,
          );
        }
      }

      if (request.method === "POST" && path === "/api/auth/verify") {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        const result = await verifyCode(env, body.email, body.code);
        if (!result.ok) return json({ error: result.error }, result.status);
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(result.token, secure) });
      }

      if (request.method === "GET" && path === "/api/auth/callback") {
        const token = await consumeLinkToken(env, url.searchParams.get("token") ?? "");
        if (!token) {
          return Response.redirect(`${baseUrl}/admin?error=expired`, 302);
        }
        return new Response(null, {
          status: 302,
          headers: { Location: `${baseUrl}/admin`, "Set-Cookie": sessionCookie(token, secure) },
        });
      }

      if (request.method === "GET" && path === "/api/auth/me") {
        const access = await resolveAdminAccess(env, request);
        if (access.state !== "organizer") return json({ error: "unauthorized" }, 401);
        const { session } = access;
        return json(
          {
            email: session.email,
            name: session.name,
            handle: session.handle ?? null,
            role: session.role ?? null,
            source: session.source ?? "email",
            canManageAccess: canManageAccess(session),
            hasMailbox: sessionMailbox(session) !== null,
          },
          200,
        );
      }

      if (request.method === "POST" && path === "/api/auth/logout") {
        const refused = crossSiteRefusal(request, url);
        if (refused) return refused;
        await endSession(env, request);
        return json({ ok: true }, 200, { "Set-Cookie": clearedCookie(secure) });
      }

      return json({ error: "not found" }, 404);
    }

    // Members Board: a member's report of a post. Public route; the reporter is
    // the regenOS DID from the verified session (worker/src/board.ts).
    if (path === "/api/board/reports") return handleCreateReport(request, env);

    // Who sees a member's RSVPs on their profile (worker/src/rsvp-visibility.ts).
    // The owner is always the verified regenOS session, never a request field.
    if (path === "/api/me/rsvp-visibility") return handleMyRsvpVisibility(request, env);
    if (path === "/api/me/rsvps") return handleMyRsvps(request, env);
    // Bringing / offering / curious: COhere-side profile extras (worker/src/profile-extras.ts).
    if (path === "/api/me/profile-extras") return handleMyProfileExtras(request, env);
    if (path === "/api/members/profile-extras") return handleMemberProfileExtras(request, env);
    const memberRsvps = /^\/api\/members\/([^/]+)\/rsvps$/.exec(path);
    if (memberRsvps) {
      let target: string;
      try {
        target = decodeURIComponent(memberRsvps[1]);
      } catch {
        return json({ error: "not found" }, 404);
      }
      return handleMemberRsvps(request, env, target);
    }

    // Notification settings, device health, and the signed email links
    // (worker/src/notify.ts), and members' harvests (worker/src/harvest.ts).
    {
      const notify = await handleNotify(request, env as unknown as NotifyRouteEnv, url);
      if (notify) return notify;
      const harvest = await handleHarvests(request, env, url);
      if (harvest) return harvest;
    }

    if (path.startsWith("/api/companion/")) return companionRoute(request, env);
    if (path.startsWith("/api/admin/companion/")) return companionRoute(request, env, (await resolveAdminAccess(env, request)).state === "organizer", true);

    // --------------------------------------------------------------- admin API

    if (path.startsWith("/api/admin/") || path === "/list") {
      const refused = crossSiteRefusal(request, url);
      if (refused) return refused;
      const access: AdminAccess = await resolveAdminAccess(env, request);
      if (access.state === "signedOut") return json({ error: "unauthorized" }, 401);
      if (access.state === "notOrganizer") {
        return json({ error: "You're not an organizer of COhere's scene.", handle: access.handle }, 403);
      }
      const session = access.session;

      // Everyone, with their submissions attached.
      if (request.method === "GET" && path === "/api/admin/people") {
        const { results } = await env.cohere
          .prepare(
            `SELECT p.*, (
               SELECT json_group_array(json_object(
                 'form_slug', s.form_slug, 'event', s.event, 'data', s.data, 'created_at', s.created_at))
               FROM submissions s WHERE s.person_id = p.id
             ) AS submissions
             FROM people p
             ORDER BY p.created_at DESC`,
          )
          .all();
        const people = results.map((row) => {
          const { submissions, ...person } = row as Record<string, unknown>;
          return {
            ...person,
            submissions: JSON.parse((submissions as string) ?? "[]").map(
              (s: { data: string } & Record<string, unknown>) => ({ ...s, data: JSON.parse(s.data) }),
            ),
          };
        });
        return json({ count: people.length, people }, 200);
      }

      // Who can sign in.
      if (request.method === "GET" && path === "/api/admin/admins") {
        const { results } = await env.cohere
          .prepare(`SELECT email, name, added_by, created_at FROM admins ORDER BY created_at`)
          .all();
        return json({ admins: results }, 200);
      }

      if ((request.method === "POST" && path === "/api/admin/admins") || (request.method === "DELETE" && path.startsWith("/api/admin/admins/"))) {
        // This list only decides who is emailed about newsletters (and, in
        // rollback mode, who may sign in by email) — stewards manage it.
        if (!canManageAccess(session)) return json({ error: ACCESS_REFUSED }, 403);
      }

      if (request.method === "POST" && path === "/api/admin/admins") {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        const email = normalizeEmail(body.email);
        if (!email || !email.includes("@")) return json({ error: "invalid email" }, 400);
        await env.cohere
          .prepare(
            `INSERT INTO admins (email, name, added_by, created_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, admins.name)`,
          )
          .bind(email, str(body.name, 200), session.email, new Date().toISOString())
          .run();
        return json({ ok: true }, 200);
      }

      if (request.method === "DELETE" && path.startsWith("/api/admin/admins/")) {
        const email = normalizeEmail(decodeURIComponent(path.slice("/api/admin/admins/".length)));
        if (session.email === email) {
          return json({ error: "you can't remove your own access" }, 400);
        }
        const remaining = await env.cohere
          .prepare(`SELECT COUNT(*) AS n FROM admins`)
          .first<{ n: number }>();
        if ((remaining?.n ?? 0) <= 1) {
          return json({ error: "there has to be at least one admin" }, 400);
        }
        await env.cohere.prepare(`DELETE FROM admins WHERE email = ?1`).bind(email).run();
        return json({ ok: true }, 200);
      }

      // Form definitions — the questions, as data.
      if (request.method === "GET" && path === "/api/admin/forms") {
        const { results } = await env.cohere
          .prepare(`SELECT * FROM forms ORDER BY active DESC, created_at DESC`)
          .all();
        const { results: counts } = await env.cohere
          .prepare(`SELECT form_slug, COUNT(*) AS n FROM submissions GROUP BY form_slug`)
          .all<{ form_slug: string; n: number }>();
        const forms = results.map((f) => {
          const form = f as Record<string, unknown>;
          const hit = counts.find((c) => c.form_slug === form.slug);
          return {
            ...form,
            fields: JSON.parse(form.fields as string),
            completion: parseCompletion(form.completion),
            submission_count: hit ? hit.n : 0,
          };
        });
        return json({ forms }, 200);
      }

      // Funnel counts for one form: reached per question, in form order.
      if (request.method === "GET" && path.startsWith("/api/admin/funnel/")) {
        return handleAdminFunnel(env, url, decodeURIComponent(path.slice("/api/admin/funnel/".length)));
      }

      // Replace a form's questions without a deploy.
      if (request.method === "PUT" && path.startsWith("/api/admin/forms/")) {
        const slug = decodeURIComponent(path.slice("/api/admin/forms/".length));
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        if (!Array.isArray(body.fields)) {
          return json({ error: "fields must be an array" }, 400);
        }
        if (
          "completion" in body &&
          body.completion !== null &&
          (typeof body.completion !== "object" || Array.isArray(body.completion))
        ) {
          return json({ error: "completion must be an object or null" }, 400);
        }
        let completionJson: string | null = null;
        if (body.completion) {
          const problem = completionProblem(body.completion as Record<string, unknown>);
          if (problem) return json({ error: problem }, 400);
          // Truncating serialized JSON stores an unparseable blob that would
          // break every read of the form, so an over-long screen is refused.
          completionJson = JSON.stringify(body.completion);
          if (completionJson.length > 4000) {
            return json({ error: "completion is too large (4000 characters serialized)" }, 400);
          }
        }
        // The admin page's "Save questions" only sends the fields, so copy that
        // lives on the same row (confirmation email, completion screen) must
        // survive a PUT that omits it. Absent key = keep; explicit null = clear.
        const existing = await env.cohere
          .prepare(`SELECT confirm_subject, confirm_body, completion FROM forms WHERE slug = ?1`)
          .bind(slug)
          .first<{ confirm_subject: string | null; confirm_body: string | null; completion: string | null }>();
        const keep = <T>(key: string, sent: T | null, kept: T | null): T | null =>
          key in body ? sent : kept;
        const now = new Date().toISOString();
        await env.cohere
          .prepare(
            `INSERT INTO forms (slug, title, event, fields, active, confirm_subject, confirm_body, completion, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?7, ?8, ?9, ?6, ?6)
             ON CONFLICT(slug) DO UPDATE SET
               title = excluded.title, event = excluded.event, fields = excluded.fields,
               active = excluded.active, confirm_subject = excluded.confirm_subject,
               confirm_body = excluded.confirm_body, completion = excluded.completion,
               updated_at = excluded.updated_at`,
          )
          .bind(
            slug,
            str(body.title, 200) ?? slug,
            str(body.event, 100),
            JSON.stringify(body.fields),
            body.active === false ? 0 : 1,
            now,
            keep("confirm_subject", str(body.confirm_subject, 200), existing?.confirm_subject ?? null),
            keep("confirm_body", str(body.confirm_body, 4000), existing?.confirm_body ?? null),
            keep("completion", completionJson, existing?.completion ?? null),
          )
          .run();
        return json({ ok: true }, 200);
      }

      // Bulk add/remove tags on the selected people (People view).
      if (request.method === "POST" && path === "/api/admin/people/tags") {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        return bulkTags(env, body);
      }

      // Organizer-only fields: tags, notes, subscribe state.
      if (request.method === "PUT" && path.startsWith("/api/admin/people/")) {
        const id = decodeURIComponent(path.slice("/api/admin/people/".length));
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        await env.cohere
          .prepare(
            `UPDATE people SET
               tags           = COALESCE(?2, tags),
               internal_notes = COALESCE(?3, internal_notes),
               subscribed     = COALESCE(?4, subscribed),
               updated_at     = ?5
             WHERE id = ?1`,
          )
          .bind(
            id,
            str(body.tags, 500),
            str(body.internal_notes, 5000),
            typeof body.subscribed === "boolean" ? (body.subscribed ? 1 : 0) : null,
            new Date().toISOString(),
          )
          .run();
        return json({ ok: true }, 200);
      }

      // Flat CSV — one row per person, one column per question on the chosen form.
      if (request.method === "GET" && path === "/api/admin/export.csv") {
        const formSlug = url.searchParams.get("form");
        const statement = formSlug
          ? env.cohere
              .prepare(
                `SELECT p.*, s.data AS answers FROM people p
                 JOIN submissions s ON s.person_id = p.id AND s.form_slug = ?1
                 ORDER BY p.created_at DESC`,
              )
              .bind(formSlug)
          : env.cohere.prepare(`SELECT p.*, NULL AS answers FROM people p ORDER BY p.created_at DESC`);
        const { results } = await statement.all<Record<string, unknown>>();

        const answerKeys = new Set<string>();
        const parsed = results.map((row) => {
          const answers = row.answers ? JSON.parse(row.answers as string) : {};
          Object.keys(answers).forEach((k) => answerKeys.add(k));
          return { row, answers };
        });

        const base = ["email", "name", "phone", "orgs", "subscribed", "tags", "source", "created_at"];
        const header = [...base, ...answerKeys];
        const lines = [header.join(",")];
        for (const { row, answers } of parsed) {
          lines.push(
            [...base.map((k) => csvCell(row[k])), ...[...answerKeys].map((k) => csvCell(answers[k]))].join(","),
          );
        }
        return new Response(lines.join("\n"), {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="cohere-${formSlug ?? "people"}.csv"`,
          },
        });
      }

      // ============ admin event + access management (feat/admin-events-access) ============
      // The COhere community calendar, managed from here. The Worker makes
      // every regenOS call itself with the site's own service token — see
      // worker/src/regenos-service.ts for why, and for the scope asymmetry
      // that makes the reads anonymous and the writes bearer-authenticated.
      // Everything below is already past the isAdmin gate above.

      if (path.startsWith("/api/admin/events")) {
        // "/api/admin/events" | "/api/admin/events/:did/:rkey[/attendance]"
        const rest = path.slice("/api/admin/events".length).replace(/^\//, "");
        let parts: string[];
        try {
          // A lone "%" in the path throws here; that is a 404, not a 500.
          parts = rest ? rest.split("/").map(decodeURIComponent) : [];
        } catch {
          return json({ error: "not found" }, 404);
        }

        if (parts.length === 0) {
          if (request.method === "GET") return handleAdminEventsList(env);
          if (request.method === "POST") return handleAdminEventCreate(request, env, url);
        }
        if (parts.length === 3 && parts[2] === "image" && ["PUT", "DELETE"].includes(request.method)) {
          return handleAdminEventImage(request, env, parts[0], parts[1]);
        }
        if (parts.length === 2) {
          const [did, rkey] = parts;
          if (request.method === "PUT") return handleAdminEventUpdate(request, env, url, did, rkey);
          if (request.method === "DELETE") return handleAdminEventDelete(env, url, did, rkey);
        }
        if (parts.length === 3 && parts[2] === "attendance" && request.method === "GET") {
          return handleAdminEventAttendance(env, parts[0], parts[1]);
        }
        return json({ error: "not found" }, 404);
      }

      if (path === "/api/admin/access" || path.startsWith("/api/admin/access/")) {
        if (!canManageAccess(session)) return json({ error: ACCESS_REFUSED }, 403);
      }
      // The Board tab: reports queue, hide/remove, approval switch. Same gate as
      // Access — any signed-in organizer, all of whom are stewards of the calendar.
      const boardResponse = await handleAdminBoard(request, env, path, session.email ?? "unknown");
      if (boardResponse) return boardResponse;

      if (request.method === "GET" && path === "/api/admin/access") {
        return handleAdminAccessList(env);
      }
      if (request.method === "POST" && path === "/api/admin/access/invite") {
        return handleAdminAccessInvite(request, env);
      }
      if (request.method === "POST" && path === "/api/admin/access/role") {
        return handleAdminAccessRole(request, env);
      }
      if (request.method === "POST" && path === "/api/admin/access/revoke") {
        return handleAdminAccessRevoke(request, env);
      }
      // ============ end admin event + access management ============

      // Email RSVPs ("RSVP · remind me", worker/src/rsvps.ts) — names and
      // addresses, so admin-only. regenOS attendance is read separately above.
      if (request.method === "GET" && path === "/api/admin/rsvps") {
        return handleAdminRsvpCounts(env);
      }
      if (request.method === "GET" && path.startsWith("/api/admin/rsvps/")) {
        let parts: string[];
        try {
          parts = path.slice("/api/admin/rsvps/".length).split("/").map(decodeURIComponent);
        } catch {
          return json({ error: "not found" }, 404);
        }
        if (parts.length === 2 && parts[0] && parts[1]) return handleAdminRsvpList(env, parts[0], parts[1]);
        return json({ error: "not found" }, 404);
      }

      // Newsletters + the Beehiiv subscriber import (worker/src/newsletter.ts).
      // Any signed-in admin may use them; the safeguards live in that file.
      if (path.startsWith("/api/admin/newsletters") || path === "/api/admin/import/beehiiv") {
        return handleNewsletterAdmin(request, env, url, session);
      }

      // Door check-in (worker/src/checkins.ts): who arrived, per event.
      if (path === "/api/admin/checkin" || path.startsWith("/api/admin/checkin/")) {
        return routeCheckin(request, env, url, session.email);
      }

      // ============ event proposal moderation queue (feat/event-proposals) ============
      // Anyone can propose an event from /propose with no account at all —
      // see worker/src/proposals.ts for the public route. Everything here is
      // already past the isAdmin gate above.
      if (path.startsWith("/api/admin/proposals")) {
        const rest = path.slice("/api/admin/proposals".length).replace(/^\//, "");
        let parts: string[];
        try {
          parts = rest ? rest.split("/").map(decodeURIComponent) : [];
        } catch {
          return json({ error: "not found" }, 404);
        }

        if (parts.length === 0 && request.method === "GET") {
          return handleAdminProposalsList(env, url.searchParams.get("status"));
        }
        if (parts.length === 2 && parts[1] === "approve" && request.method === "POST") {
          return handleAdminProposalApprove(env, url, parts[0], session.email);
        }
        if (parts.length === 2 && parts[1] === "reject" && request.method === "POST") {
          return handleAdminProposalReject(request, env, parts[0], session.email);
        }
        return json({ error: "not found" }, 404);
      }
      // ============ end event proposal moderation queue ============

      // Legacy: the raw KV signups, kept until we're confident D1 has everything.
      if (request.method === "GET" && path === "/list") {
        const signups: unknown[] = [];
        let cursor: string | undefined;
        do {
          const page = await env.SIGNUPS.list({ prefix: "email:", cursor });
          for (const key of page.keys) {
            const value = await env.SIGNUPS.get(key.name, "json");
            if (value) signups.push(value);
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
        return json({ count: signups.length, signups }, 200);
      }

      return json({ error: "not found" }, 404);
    }

    // ----------------------------------------------------------- unsubscribe

    // Every email we send has to carry a working opt-out. The token is the
    // one stored on the person's row, so no sign-in is involved.
    if (path === "/unsubscribe") {
      const token = url.searchParams.get("token") ?? "";
      const person = token
        ? await env.cohere
            .prepare(`SELECT id, email FROM people WHERE unsubscribe_token = ?1`)
            .bind(token)
            .first<{ id: string; email: string }>()
        : null;

      if (person && request.method === "POST") {
        await env.cohere
          .prepare(`UPDATE people SET subscribed = 0, updated_at = ?2 WHERE id = ?1`)
          .bind(person.id, new Date().toISOString())
          .run();
        return new Response(unsubscribePage("done", person.email), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      return new Response(unsubscribePage(person ? "confirm" : "unknown", person?.email ?? "", token), {
        status: person ? 200 : 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Resend's delivery events (bounces, complaints, deliveries) for newsletter
    // mail. Authenticated by its Svix signature, not a session; 503 until
    // RESEND_WEBHOOK_SECRET is set (worker/src/resend-webhook.ts).
    if (path === "/api/webhooks/resend") {
      return handleResendWebhook(request, env);
    }

    // The cancel link every admin gets when a newsletter is confirmed. GET
    // shows a button; only POST cancels (scanners prefetch GETs).
    if (path === "/newsletter/cancel" && (request.method === "GET" || request.method === "POST")) {
      return handleNewsletterCancelLink(request, env, url);
    }

    // ------------------------------------------------------------ email RSVPs

    // "RSVP · remind me" without an account (worker/src/rsvps.ts). The cancel
    // link works without sign-in: GET renders a page that auto-POSTs (so a
    // scanner fetching the URL cancels nothing); POST removes, and is also the
    // mail provider's RFC 8058 one-click target.
    if (request.method === "POST" && path === "/api/rsvp") {
      return handleCreateRsvp(request, env, url);
    }
    if (path === "/rsvp/cancel" && (request.method === "GET" || request.method === "POST")) {
      return handleRsvpCancel(request, env, url);
    }

    // -------------------------------------------------------------- site config

    // What the SPA needs to know about this deployment: whether the regenOS
    // sign-in lane is on, and which collective new events belong to. Both are
    // public facts; no-store so flipping the flag propagates immediately.
    if (request.method === "GET" && path === "/api/config") {
      return json(
        {
          regenosLoginEnabled: isRegenosLoginEnabled(env),
          collectiveDid: env.REGENOS_COLLECTIVE_DID?.trim() || null,
        },
        200,
        { ...cors, "Cache-Control": "no-store" },
      );
    }

    // Newsletter images (newsletter-images.ts): public, since email clients fetch them.
    if ((request.method === "GET" || request.method === "HEAD") && path.startsWith(NEWSLETTER_MEDIA_PREFIX)) {
      return handleNewsletterImage(request, env, path.slice(NEWSLETTER_MEDIA_PREFIX.length));
    }

    // ------------------------------------------------------ community calendar

    // Read-only proxy to the regenOS commons calendar (see events.ts) — the
    // AppView has no CORS, so the browser can't reach it directly. Same-origin
    // GETs only; no credentials are forwarded either way.
    if (request.method === "GET" && path.startsWith("/api/event-image/")) {
      const parts = path.slice("/api/event-image/".length).split("/");
      try {
        if (parts.length === 2) return await handleEventImage(request, env, decodeURIComponent(parts[0]), decodeURIComponent(parts[1]));
      } catch { /* malformed path */ }
      return json({ error: "not found" }, 404);
    }
    if (request.method === "GET" && path === "/api/events") {
      return handleEventsList(request, env, cors);
    }
    // The calendar as a feed on our own domain, so Google can subscribe in one tap (calendar-feed.ts).
    if ((request.method === "GET" || request.method === "HEAD") && path === CALENDAR_FEED_PATH) {
      return handleCalendarFeed(request, env);
    }
    if (request.method === "GET" && path.startsWith("/api/events/")) {
      const parts = path.slice("/api/events/".length).split("/");
      if (parts.length === 2 && parts[0] && parts[1]) {
        try {
          return await handleEventDetailWithArchive(
            env,
            decodeURIComponent(parts[0]),
            decodeURIComponent(parts[1]),
            cors,
            url.origin,
          );
        } catch {
          // Malformed percent-encoding (e.g. /api/events/%ff/x) is just a bad path.
        }
      }
      return json({ error: "not found" }, 404, cors);
    }

    // ============ propose an event, no account needed (feat/event-proposals) ============
    // Anyone can suggest an event for the calendar; it lands as a `pending`
    // row and an organizer approves or rejects it from /admin's Proposals
    // tab (worker/src/proposals.ts). Never publishes to regenOS by itself.
    if (request.method === "POST" && path === "/api/events/propose") {
      return handleProposeEvent(request, env, url);
    }
    // ============ end propose an event ============

    // ------------------------------------------------------------ public forms

    // Counts-only registration funnel beacons (worker/src/funnel.ts).
    if (path.startsWith("/api/funnel/")) {
      return handleFunnelEvent(request, env, decodeURIComponent(path.slice("/api/funnel/".length)));
    }

    // The questions for a form, so the site can render whatever the admin defines.
    if (request.method === "GET" && path.startsWith("/api/form/")) {
      const formSlug = decodeURIComponent(path.slice("/api/form/".length));
      const form = await env.cohere
        .prepare(`SELECT slug, title, event, fields, active, completion FROM forms WHERE slug = ?1`)
        .bind(formSlug)
        .first<{
          slug: string;
          title: string;
          event: string | null;
          fields: string;
          active: number;
          completion: string | null;
        }>();
      if (!form) return json({ error: "unknown form" }, 404, cors);
      return json(
        {
          ...form,
          fields: JSON.parse(form.fields),
          active: Boolean(form.active),
          completion: parseCompletion(form.completion),
        },
        200,
        { ...cors, "Cache-Control": "public, max-age=60" },
      );
    }

    // Generic submission: any form in the `forms` table.
    if (request.method === "POST" && path.startsWith("/api/submit/")) {
      const formSlug = decodeURIComponent(path.slice("/api/submit/".length));
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid JSON" }, 400, cors);
      }

      if (typeof body.website === "string" && body.website.length > 0) {
        return json({ ok: true }, 200, cors); // honeypot
      }

      const form = await env.cohere
        .prepare(`SELECT slug, event, active, confirm_subject, confirm_body FROM forms WHERE slug = ?1`)
        .bind(formSlug)
        .first<{
          slug: string;
          event: string | null;
          active: number;
          confirm_subject: string | null;
          confirm_body: string | null;
        }>();
      if (!form) return json({ error: "unknown form" }, 404, cors);
      if (!form.active) return json({ error: "this form is closed" }, 410, cors);

      // Signed in with a verified email, the registration is the caller's own
      // and the email comes from the session, never the body. The session is
      // a cookie, so this write refuses cross-site callers.
      if (hasSessionCookie(request)) {
        const refused = refuseCrossSiteWrite(request);
        if (refused) return refused;
      }
      const registrant = await readRegistrant(request, env);
      if (registrant.kind === "unavailable") {
        return json({ error: "We couldn't confirm your account right now. Please try again in a moment." }, 503, cors);
      }
      const verified = registrant.kind === "verified";
      // A suggestion box is not an identity record: a signed-in suggestion
      // neither replaces an earlier one nor rewrites the person's details.
      const owner = verified && !SUGGESTION_FORMS.has(formSlug);

      const email = verified
        ? registrant.email
        : typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!EMAIL_RE.test(email) || email.length > 254) {
        return json({ error: "invalid email" }, 400, cors);
      }

      // Anyone else never overwrites an existing registration. The answer is
      // the ordinary success plus one flag, so the page can offer sign-in; no
      // name, no answers, and no email goes out.
      const already = await env.cohere
        .prepare(
          `SELECT 1 AS found FROM submissions s JOIN people p ON p.id = s.person_id
           WHERE p.email = ?1 AND s.form_slug = ?2 LIMIT 1`,
        )
        .bind(email, formSlug)
        .first<{ found: number }>();
      if (already && !owner) return json({ ok: true, alreadyRegistered: true }, 200, cors);

      const answers = (body.answers ?? {}) as Record<string, unknown>;
      // Sent but empty clears (for the owner); not sent at all keeps.
      const sent = (key: string, max: number) => (key in body ? str(body[key], max) : undefined);
      const personId = await upsertPerson(
        env,
        {
          email,
          name: sent("name", 200),
          phone: sent("phone", 60),
          orgs: sent("orgs", 300),
          source: `form:${formSlug}`,
        },
        owner,
      );
      const updated = owner && Boolean(already);
      if (owner) {
        await recordSubmission(env, personId, formSlug, form.event, answers);
      } else if (!(await recordFirstSubmission(env, personId, formSlug, form.event, answers))) {
        // Lost a race with another submit for the same email: same answer as above.
        return json({ ok: true, alreadyRegistered: true }, 200, cors);
      }
      // Off the request path: a slow counter must never delay a registration.
      if (!updated) ctx.waitUntil(recordSubmitted(env, formSlug));

      // Confirmation mail, if this form defines one. Copy lives in the
      // database alongside the questions, so it is editable without a deploy.
      // Failing to send must not fail the registration itself. An edit to an
      // existing registration is not confirmed again.
      if (form.confirm_subject && !updated) {
        try {
          const person = await env.cohere
            .prepare(`SELECT name, unsubscribe_token FROM people WHERE id = ?1`)
            .bind(personId)
            .first<{ name: string | null; unsubscribe_token: string }>();
          const firstName = (person?.name ?? "").trim().split(/\s+/)[0];
          const paragraphs = (form.confirm_body ?? "")
            .split(/\n{2,}/)
            .map((p) => `<p style="margin:0 0 14px;line-height:1.6">${escapeHtml(p.trim())}</p>`)
            .join("");
          const base = env.PUBLIC_BASE_URL || url.origin;
          const unsubscribe = `${base}/unsubscribe?token=${person?.unsubscribe_token ?? ""}`;
          await sendMail(env, email, {
            subject: form.confirm_subject,
            html: mailShell(
              firstName ? `Thanks, ${escapeHtml(firstName)}.` : "Thanks for registering.",
              paragraphs,
              `You're receiving this because you registered at cohereboulder.org. ` +
                `<a href="${unsubscribe}" style="color:#36558F">Unsubscribe</a>.`,
            ),
            text: `${form.confirm_body ?? ""}\n\nUnsubscribe: ${unsubscribe}`,
          });
        } catch (error) {
          console.error("confirmation email failed:", error instanceof Error ? error.message : error);
        }
      }

      // A form may carry the email-list opt-in; honour it either way.
      if (typeof body.subscribed === "boolean") {
        await env.cohere
          .prepare(`UPDATE people SET subscribed = ?2, updated_at = ?3 WHERE id = ?1`)
          .bind(personId, body.subscribed ? 1 : 0, new Date().toISOString())
          .run();
      }

      return json(updated ? { ok: true, updated: true } : { ok: true }, 200, cors);
    }

    // Legacy "stay in the loop" capture. Writes D1 and KV so nothing is lost
    // while the old shape is still deployed on the site.
    if (request.method === "POST" && path === "/") {
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid JSON" }, 400, cors);
      }

      if (typeof body.website === "string" && body.website.length > 0) {
        return json({ ok: true }, 200, cors); // honeypot
      }

      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!EMAIL_RE.test(email) || email.length > 254) {
        return json({ error: "invalid email" }, 400, cors);
      }

      const source = str(body.source, 100) ?? "website";
      const signedUpAt = new Date().toISOString();

      const personId = await upsertPerson(env, {
        email,
        name: str(body.name, 200),
        source: `signup:${source}`,
      });
      await recordSubmission(env, personId, "signup-2026", "october2026", {
        source,
        language: str(body.language, 10) ?? "en",
      });

      await env.SIGNUPS.put(
        `email:${email}`,
        JSON.stringify({
          email,
          name: str(body.name, 200) ?? undefined,
          source,
          language: str(body.language, 10) ?? undefined,
          signedUpAt,
        }),
      );

      return json({ ok: true }, 200, cors);
    }

    // Anything the Worker doesn't claim is a request for the site itself.
    if (path.startsWith("/api/") || path === "/list") {
      return json({ error: "not found" }, 404, cors);
    }

    // Static pages plus every upcoming event, for search engines (seo.ts).
    if ((request.method === "GET" || request.method === "HEAD") && path === "/sitemap.xml") {
      return handleSitemap(request, env);
    }

    // Per-page <head> for link previews and crawlers (event pages get their
    // own title/description; every page its own canonical), plus immutable
    // caching for hashed /assets/*. Best-effort: falls back to the file as-is.
    const asset = await env.ASSETS.fetch(request);
    const decorated = await decorateAssetResponse(request, asset, env);
    if (path.startsWith("/n/")) {
      // Emailed-link pages carry a bearer token in the URL: keep them out of search and out of Referer headers.
      const out = new Response(decorated.body, decorated);
      out.headers.set("X-Robots-Tag", "noindex, nofollow");
      out.headers.set("Referrer-Policy", "no-referrer");
      out.headers.set("Cache-Control", "no-store");
      return out;
    }
    return decorated;
  },

  // Companion runs at 12:00, 15:00 and 21:00 UTC, with minute ticks for retries.
  // Its errors are contained so the existing schedules still run:
  //  - "0 15 * * *", daily at 15:00 UTC — 9am in Boulder during MDT, 8am after
  //    DST ends. Day-before RSVP reminders and the 30-day RSVP purge. Safe to
  //    run twice: rows are claimed before sending (worker/src/rsvps.ts). Also
  //    forgets Resend webhook replay-guard rows older than 60 days.
  //  - NEWSLETTER_CRON, every minute — starts newsletters whose 15-minute hold
  //    has passed and sends the next batch (worker/src/newsletter.ts). Cheap
  //    when idle: two indexed SELECTs.
  async scheduled(controller: { scheduledTime: number; cron?: string }, env: Env): Promise<void> {
    const now = new Date(controller.scheduledTime);
    try { await runCompanionCron(env, now); } catch { console.error("companion cron failed"); }
    // Morning note, harvest invites and the 8 PM note: a no-op unless NOTIFY_PAUSED is "false".
    try {
      const sent = await runNotifyCron(env, now);
      if (sent.sent || sent.skipped) console.info("notify cron:", JSON.stringify(sent));
    } catch (error) { console.error("notify cron failed:", error instanceof Error ? error.message : error); }
    if (controller.cron === NEWSLETTER_CRON) {
      const result = await runNewsletterCron(env, now);
      if (result.started || result.sent || result.failed || result.skipped || result.retried || result.completed || result.aborted) {
        console.info("newsletter cron:", JSON.stringify(result));
      }
      return;
    }
    if (controller.cron !== "0 15 * * *") return;
    // Door check-ins share the RSVPs' 30-days-after-the-event retention. Run
    // first and on its own, so a regenOS hiccup in the reminder pass can never
    // keep check-in rows past their deletion date.
    try {
      const checkins = await runCheckinRetention(env, now);
      console.info("checkin retention:", JSON.stringify(checkins));
    } catch (error) {
      console.error("checkin retention failed:", error instanceof Error ? error.message : error);
    }
    const result = await runRsvpCron(env, now);
    console.info("rsvp cron:", JSON.stringify(result));
    const purged = await purgeWebhookEvents(env, now).catch(() => 0);
    if (purged) console.info("resend webhook events purged:", purged);
  },
};
