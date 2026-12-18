// End-to-end proof of the regenOS hosting lane, in a real browser against the
// mock AppView (scripts/regenos-mock.mjs) — sign-in panel, the magic-link
// wizard, the proxy's cookie isolation, event create/edit/delete, and the
// Spanish toggle.
//
// The load-bearing assertion is invisible: every step past the wizard only
// works if the browser actually STORED the `__Host-rs_session` cookie our
// Worker relayed — a proxy that mangles Set-Cookie fails here, not silently.
//
// Usage (three terminals, or backgrounded):
//   node scripts/regenos-mock.mjs
//   npx wrangler dev --port 8789 \
//     --var REGENOS_LOGIN_ENABLED:true \
//     --var REGENOS_BASE_URL:http://127.0.0.1:9944 \
//     --var REGENOS_COLLECTIVE_DID:did:plc:mockscene
//   node scripts/regenos-e2e.mjs http://127.0.0.1:8789

import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import { signInBrowser } from "./lib/e2e-auth.mjs";

const target = process.argv[2];
if (!target) {
  console.error("usage: node scripts/regenos-e2e.mjs <wrangler-dev-url>");
  process.exit(2);
}

const failures = [];
let step = "";
function ok(message) {
  console.log(`ok  ${message}`);
}
function fail(message) {
  failures.push(`${step}: ${message}`);
  console.error(`FAIL  ${step}: ${message}`);
}

const browser = await chromium.launch();
async function localContext() {
  const ctx = await browser.newContext({ timezoneId: "UTC", serviceWorkers: "block" });
  // Frozen before the gathering: from Oct 15–25 the Calendar opens on today's day, but the mock
  // seeds its events relative to the wall clock. Pinning the browser's date keeps the default
  // "every upcoming date" view whatever day this runs (and after the gathering ends).
  // setSystemTime, not setFixedTime: this lane waits out a query's staleTime, so time must keep flowing.
  await ctx.clock.setSystemTime(new Date("2026-10-01T18:00:00Z"));
  // All browser API & mock OAuth traffic belongs on loopback. External media is
  // not under test and must never make this lane depend on third-party hosts.
  await ctx.route("**/*", route => {
    if (new URL(route.request().url()).hostname === "127.0.0.1") return route.continue();
    return route.fulfill({ contentType: "text/html", body: "" });
  });
  return ctx;
}
const context = await localContext();
const page = await context.newPage();
page.on("pageerror", (error) => fail(`uncaught page error — ${error}`));
const eventName = `E2E Fiesta ${Date.now().toString(36)}`;

async function checkHeaderLayout(signedIn) {
  for (const language of ["en", "es"]) {
    if (language === "es") await page.getByRole("button", { name: /^(En\/Es|Es)$/ }).click();
    for (const width of [768, 800, 900, 1023, 1067, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(() => document.fonts.ready);
      if (!await page.getByTestId("app-tabs").isVisible()) fail(`App tabs hidden: signedIn=${signedIn}, ${language}, ${width}px`);
      const overflow = await page.evaluate(() => {
        const nav = document.querySelector("nav");
        return document.documentElement.scrollWidth > innerWidth || [...nav.querySelectorAll("a, button")].some(el => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && (rect.left < 0 || rect.right > innerWidth - 16);
        });
      });
      if (overflow) fail(`Header overflows or lacks margin: signedIn=${signedIn}, ${language}, ${width}px`);
    }
  }
  await page.getByRole("button", { name: /^(Es\/En|En)$/ }).click();
  await page.setViewportSize({ width: 1280, height: 800 });
}

try {
  // Presentation checks stub reads only, including a hosted event host.
  // Real sign-in/cookie behavior remains covered by the mock wizard below.
  const shots = process.env.HANDLES_SHOTS_DIR;
  if (shots) await mkdir(shots, { recursive: true });
  const displayContext = await localContext();
  try {
    const displayPage = await displayContext.newPage();
    // Each page is checked in English, then Spanish: start every load in English (the site now remembers a choice).
    await displayPage.addInitScript(() => { try { localStorage.removeItem("cohere-language"); } catch { /* opaque frame */ } });
    await displayPage.route("**/xrpc/social.scenius.getSession", route => route.fulfill({
      json: { did: "did:plc:display", handle: "aaron.techne.town", kind: "user" },
    }));
    await displayPage.route("**/api/me/registration", route => route.fulfill({ json: { registered: null } }));
    await displayPage.route("**/api/events/*/ev-seed1", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.event.hostName = "host.scenius.social";
      await route.fulfill({ json: data });
    });
    for (const path of ["/", "/events", "/board", "/register", "/events/did:plc:mockscene/ev-seed1"]) {
      await displayPage.goto(new URL(path, target).href, { waitUntil: "networkidle" });
      for (const language of ["en", "es"]) {
        if (language === "es") await displayPage.getByRole("button", { name: /^(En\/Es|Es)$/ }).click();
        if (path.includes("ev-seed1")) await displayPage.getByText(language === "en" ? "Hosted by host" : "Organizado por host", { exact: true }).waitFor();
        for (const width of [390, 1280]) {
          await displayPage.setViewportSize({ width, height: 844 });
          const bodyText = await displayPage.evaluate(() => document.body.innerText);
          if (/scenius\.social|techne\.town/i.test(bodyText)) throw new Error(`Hosted suffix visible on ${path}, ${language}, ${width}`);
          if (path === "/") {
            if (width === 390) await displayPage.getByRole("button", { name: language === "en" ? "Open menu" : "Abrir menú", exact: true }).click();
            else {
              const account = displayPage.getByRole("button", { name: "aaron", exact: true });
              if (await account.getAttribute("title") !== "aaron") throw new Error("Account tooltip contains full handle");
              await account.click();
            }
            if (/scenius\.social|techne\.town/i.test(await displayPage.evaluate(() => document.body.innerText))) throw new Error("Hosted suffix visible in account menu");
            if (shots) await displayPage.screenshot({ path: `${shots}/header-${language}-${width}.png`, animations: "disabled" });
            if (width === 390) await displayPage.getByRole("button", { name: language === "en" ? "Close menu" : "Cerrar menú", exact: true }).click();
            else await displayPage.keyboard.press("Escape");
          }
        }
      }
    }
    ok("hosted handles (.techne.town & .scenius.social) stay short on signed-in pages, en/es, phone/desktop");
  } finally {
    await displayContext.close();
  }
  // Session appearance via real Sign in with Techne OAuth preserves the return path.
  for (const path of ["/register", "/join/abc", "/board", "/"]) {
    const routingContext = await localContext();
    try {
      const routingPage = await routingContext.newPage();
      await routingPage.goto(new URL(path, target).href, { waitUntil: "networkidle" });
      await routingPage.getByRole("button", { name: "Sign in", exact: true }).first().click();
      const dialog = routingPage.getByRole("dialog");
      const expected = path === "/" ? "/events" : path;
      const hiddenReturn = await dialog.locator('input[name="returnTo"]').inputValue();
      if (hiddenReturn !== expected) throw new Error(`Dialog returnTo for ${path} was ${hiddenReturn}, expected ${expected}`);
      await dialog.getByTestId("techne-signin-submit").click();
      await routingPage.locator('a[data-persona="tester.mock.test"]').waitFor({ timeout: 10_000 });
      await routingPage.locator('a[data-persona="tester.mock.test"]').click();
      await routingPage.waitForURL(new URL(expected, target).href, { timeout: 15_000 });
      await routingPage.getByTestId("nav-handle").first().waitFor({ timeout: 10_000 });
      if (new URL(routingPage.url()).pathname !== expected) throw new Error(`Sign-in left ${path}`);
      ok(`Sign in with Techne on ${path} lands on ${expected}`);
    } finally {
      await routingContext.close();
    }
  }
  const techneMeta = await context.request.get(new URL("/techne/client-metadata.json", target).href);
  if (techneMeta.status() !== 200) throw new Error(`/techne/client-metadata.json answered ${techneMeta.status()}`);
  const metaJson = await techneMeta.json();
  if (!metaJson.dpop_bound_access_tokens || !String(metaJson.client_id).endsWith("/techne/client-metadata.json")) {
    throw new Error(`Invalid /techne/client-metadata.json: ${JSON.stringify(metaJson)}`);
  }
  const oldMetadata = await context.request.get(new URL("/oauth-client-metadata.json", target).href);
  if (oldMetadata.status() !== 404) throw new Error("Old /oauth-client-metadata.json must return 404");
  for (const nsid of ["beginSignup", "verifySignup", "setSignupProfile", "createCustodialAccount", "verifyEmail", "beginOAuth", "oauthCallback", "respondToRequest"]) {
    const response = await context.request.get(new URL(`/xrpc/social.scenius.${nsid}`, target).href);
    if (response.status() !== 404) throw new Error(`Retired/unused ${nsid} must return 404`);
  }
  ok("/techne/client-metadata.json is live; legacy magic-link & unused endpoints return 404");

  const icsRes = await context.request.get(new URL("/calendar.ics", target).href);
  const icsBody = await icsRes.text();
  if (icsRes.status() !== 200 || !(icsRes.headers()["content-type"] ?? "").startsWith("text/calendar") || !icsBody.includes("SUMMARY:Seed Gathering") || /^SUMMARY:TEST\r?$/im.test(icsBody)) {
    throw new Error(`Invalid /calendar.ics response: ${icsRes.status()}`);
  }
  ok("/calendar.ics serves 200 text/calendar generated by the Worker with no TEST records");
  await page.goto(new URL("/board", target).href, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "This part of COhere is for members." }).waitFor();
  const gate = page.getByTestId("members-gate");
  await gate.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await gate.getByRole("link", { name: "Register for COhere", exact: true }).waitFor();
  ok("signed-out Board shows the members-only gate, with sign in and register");
  // ── 1. Anonymous calendar: the sign-in affordance renders ─────────────────
  step = "sign-in panel";
  await page.goto(new URL("/calendar", target).toString(), { waitUntil: "networkidle" });
  const headerLinks = await page.locator("nav").first().getByRole("link").allTextContents();
  if (!headerLinks[0]?.includes("Today") || !headerLinks[1]?.includes("Calendar") || !headerLinks[2]?.includes("Board") || !headerLinks[3]?.includes("More")) fail(`App tabs do not follow the logo: ${headerLinks.join(" | ")}`);
  await checkHeaderLayout(false);
  if (await page.getByTestId("app-tabs").getByRole("link", { name: "Calendar" }).getAttribute("aria-current") !== "page") fail("Calendar tab lacks active marker");
  ok("Today, Calendar, Board and More are the app tabs and stay visible from 768px");
  // A week out, the home hero's only call to action is Register; the
  // email-only subscribe lives in the footer.
  await page.goto(new URL("/", target).toString(), { waitUntil: "networkidle" });
  const heroRegister = page.getByRole("link", { name: "Join COhere" }).first();
  await heroRegister.waitFor();
  const hero = page.locator("section", { has: heroRegister }).first();
  const heroEmail = await hero.locator("input[type=email]").count();
  const footerEmail = await page.locator("footer input[type=email]").count();
  if (heroEmail !== 0 || footerEmail !== 1) fail(`home email fields: hero=${heroEmail} footer=${footerEmail}`);
  ok("home hero is register-only; the footer keeps the email subscribe");
  await page.goto(new URL("/calendar", target).toString(), { waitUntil: "networkidle" });
  // The nav's Sign in opens the single Sign in with Techne dialog (no email form).
  await page.getByRole("button", { name: "Sign in", exact: true }).first().click();
  await page.getByRole("dialog").getByText("Sign in to COhere").waitFor({ timeout: 10_000 });
  if ((await page.getByRole("dialog").locator("input[type=email]").count()) !== 0) fail("sign-in dialog still renders an email input");
  await page.getByRole("dialog").getByTestId("techne-create-submit").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  ok("nav Sign in opens the Sign in with Techne dialog with zero email inputs");

  // Secondary "Create an account" forwards prompt=create to Techne.
  step = "prompt=create";
  {
    const createCtx = await localContext();
    try {
      const cp = await createCtx.newPage();
      await cp.goto(new URL("/login", target).href, { waitUntil: "networkidle" });
      await cp.getByTestId("techne-create-submit").click();
      await cp.locator('body[data-prompt="create"]').waitFor({ timeout: 10_000 });
      ok("Create an account forwards prompt=create to Techne authorize");
    } finally {
      await createCtx.close();
    }
  }

  // ── 2. Sign in with Techne from /calendar ─────────────────────────────────
  step = "techne oauth sign-in";
  await page.getByRole("button", { name: "Sign in", exact: true }).last().click();
  await page.getByTestId("techne-signin-submit").click();
  await page.locator('a[data-persona="tester.mock.test"]').waitFor({ timeout: 10_000 });
  await page.locator('a[data-persona="tester.mock.test"]').click();
  await page.waitForURL("**/calendar", { timeout: 15_000 });
  ok("Sign in with Techne OAuth 2.1 round-trip completed and returned to /calendar");

  // ── 3. Back on the calendar, the session cookie must have stuck ───────────
  step = "session";
  await page.goto(new URL("/", target).href, { waitUntil: "networkidle" });
  if (new URL(page.url()).pathname !== "/") fail("normal signed-in home visit redirected");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("bottom-tabs").getByRole("link", { name: "Board" }).click();
  await page.getByRole("heading", { name: "Board", exact: true }).waitFor();
  await page.getByRole("button", { name: "Write a post" }).filter({ visible: true }).first().waitFor();
  if (await page.getByTestId("members-gate").count()) fail("signed-in member's Board still shows the gate");
  // The Board is an Almanac screen now: its tab bar is app-tabs, not the old bottom-tabs.
  await page.getByTestId("app-tabs").getByRole("link", { name: "Calendar" }).click();
  await page.waitForURL("**/calendar");
  await page.setViewportSize({ width: 1280, height: 800 });
  await checkHeaderLayout(true);
  ok("sign-in completes and normal home visits stay on home; phone tabs switch to the signed-in Board; header tabs remain visible from 768px");
  await page.getByTestId("nav-handle").first().waitFor({ timeout: 10_000 });
  await page.getByText("tester.mock.test").first().waitFor();
  // The nav's account control shows the same handle once signed in.
  const navHandle = (await page.getByTestId("nav-handle").first().textContent())?.trim();
  if (navHandle !== "tester.mock.test") fail(`nav account control shows ${navHandle ?? "(nothing)"}`);
  else ok("nav shows the signed-in handle");
  ok("browser stored the httpOnly cohere_techne cookie; getSession sees the account");

  // ── 3b. Cookie isolation ──────────────────────────────────────────────────
  // Session cookies belong strictly to COhere's Worker; no upstream proxy relays
  // cookies or lets upstream plant cookies on this origin.
  step = "cookie isolation";
  await context.addCookies([
    { name: "cohere_session", value: "decoy-admin-session", url: target },
  ]);
  const jar = await context.cookies(target);
  const techneJar = jar.find((c) => c.name === "cohere_techne" || c.name === "__Host-cohere_techne");
  if (!techneJar?.httpOnly) {
    fail("Techne session cookie missing or not HttpOnly");
  }
  const planted = jar.find((c) => c.name === "cohere_session");
  if (planted?.value !== "decoy-admin-session") {
    fail(`cohere_session altered unexpectedly (now: ${planted ? planted.value : "gone"})`);
  } else {
    ok("httpOnly Techne cookie is isolated from cohere_session");
  }
  await context.clearCookies({ name: "cohere_session" });

  // ── 3c. RSVP as the signed-in user, on regenOS through the proxy ─────────
  step = "signed-in rsvp";
  await page.goto(new URL("/events/did:plc:mockscene/ev-seed1", target).toString(), { waitUntil: "networkidle" });
  const rsvpPanel = page.getByTestId("event-rsvp");
  await rsvpPanel.getByRole("button", { name: "RSVP", exact: true }).click();
  await rsvpPanel.getByTestId("rsvp-state").getByText("Going", { exact: true }).waitFor({ timeout: 10_000 });
  await page.reload({ waitUntil: "networkidle" });
  await rsvpPanel.getByTestId("rsvp-state").waitFor({ timeout: 10_000 });
  ok("rsvp going → getEventAttendance.mySeat reads back 'You're going' after a reload");
  await rsvpPanel.getByRole("button", { name: "Cancel my RSVP" }).click();
  await rsvpPanel.getByRole("button", { name: "RSVP", exact: true }).waitFor({ timeout: 10_000 });
  if (await rsvpPanel.getByTestId("rsvp-form").count()) fail("signed-in visitor was shown the email form");
  ok("notgoing withdraws; no email form for a signed-in visitor");
  await page.goto(new URL("/calendar", target).toString(), { waitUntil: "networkidle" });

  // ── 3d. One-click RSVP from a calendar card when signed in ───────────────
  step = "one-click card rsvp";
  const seedCard = page.getByTestId("event-card").filter({ hasText: "Seed Gathering" }).first();
  // Slow the write so a second click lands while the first is in flight: it
  // must neither navigate (fall through to the card link) nor RSVP twice.
  let rsvpWrites = 0;
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  await page.route("**/xrpc/social.scenius.rsvp", async (route) => {
    rsvpWrites += 1;
    await writeGate;
    await route.continue();
  });
  const cardButton = seedCard.getByTestId("card-rsvp");
  await page.setViewportSize({ width: 390, height: 844 });
  if ((await cardButton.boundingBox()).height < 44) fail("card RSVP is shorter than 44px");
  for (const label of ["RSVP", "Confirmar"]) {
    await cardButton.getByText(label, { exact: true }).waitFor();
    const addButton = seedCard.getByRole("button", { name: /^(Add to calendar|Añadir al calendario)$/ });
    const [rsvpBox, addBox] = await Promise.all([cardButton.boundingBox(), addButton.boundingBox()]);
    if (rsvpBox.height < 44 || addBox.height < 44 || Math.abs(rsvpBox.y - addBox.y) > 1) fail(`mobile action sizing/row failed for ${label}`);
    if (await addButton.evaluate((el) => getComputedStyle(el).whiteSpace !== "nowrap" || el.scrollWidth > el.clientWidth)) fail("calendar label wraps or overflows");
    await page.getByRole("button", { name: label === "RSVP" ? /^(En\/Es|Es)$/ : /^(Es\/En|En)$/ }).filter({ visible: true }).click();
  }
  const preview = seedCard.getByTestId("card-description");
  const clamped = await preview.evaluate((el) => ({
    clamp: getComputedStyle(el).webkitLineClamp,
    children: el.children.length,
    text: el.textContent,
  }));
  if (clamped.children !== 0 || /[\r\n]|^…$/.test(clamped.text.trim())) fail("description is not one clamped text block");
  if ((await seedCard.getByRole("link", { name: "Seed Gathering", exact: true }).boundingBox()).height < 44) fail("card title tap target is shorter than 44px");
  // Let the attendance query become stale, then refetch it while the write
  // is held. A changed seat must never clear the independent write lock.
  await page.waitForTimeout(31_000);
  await cardButton.click();
  // Prove the second click lands WHILE busy: wait for aria-busy, then
  // force it (a normal click would wait for the button to free up).
  await seedCard.locator('[data-testid="card-rsvp"][aria-busy="true"]').waitFor({ timeout: 5_000 });
  for (let tries = 0; rsvpWrites === 0 && tries < 250; tries++) await page.waitForTimeout(20);
  if (rsvpWrites !== 1) throw new Error("first card write never reached the held route");
  let attendanceRefetched = false;
  await page.route("**/xrpc/social.scenius.getEventAttendance?**", async (route) => {
    attendanceRefetched = true;
    await route.fulfill({ json: { mySeat: "confirmed", attendance: "open" } });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await cardButton.getByText("Going", { exact: true }).waitFor({ timeout: 5_000 });
  if (!attendanceRefetched) fail("attendance did not refetch during the held write");
  await cardButton.click({ force: true });
  await page.waitForTimeout(300);
  if (rsvpWrites !== 1) fail(`mid-write attendance refetch allowed ${rsvpWrites} writes (including an unintended cancel)`);
  releaseWrite();
  await page.unroute("**/xrpc/social.scenius.getEventAttendance?**");
  if (!new URL(page.url()).pathname.startsWith("/calendar")) fail(`a busy click navigated to ${page.url()}`);
  await cardButton.getByText("Going", { exact: true }).waitFor({ timeout: 10_000 });
  await seedCard.locator('[data-testid="card-rsvp"][aria-busy="true"]').waitFor({ state: "detached" });
  await page.unroute("**/xrpc/social.scenius.rsvp");
  if (rsvpWrites !== 1) fail(`card RSVP wrote ${rsvpWrites} times for two quick clicks`);
  if (!new URL(page.url()).pathname.startsWith("/calendar")) fail(`card RSVP navigated away to ${page.url()}`);
  await page.goto(new URL("/events/did:plc:mockscene/ev-seed1", target).toString(), { waitUntil: "networkidle" });
  await rsvpPanel.getByTestId("rsvp-state").getByText("Going", { exact: true }).waitFor({ timeout: 10_000 });
  const banner = page.getByTestId("event-banner");
  const untinted = await banner.evaluate((img) =>
    img.parentElement.children.length === 1 && getComputedStyle(img).filter === "none" && getComputedStyle(img).mixBlendMode === "normal");
  if (!untinted) fail("banner has an overlay sibling or image filter/blend");
  ok("a signed-in card click RSVPs in place, and the detail page agrees");
  await rsvpPanel.getByRole("button", { name: "Cancel my RSVP" }).click();
  await rsvpPanel.getByRole("button", { name: "RSVP", exact: true }).waitFor({ timeout: 10_000 });
  await page.goto(new URL("/calendar", target).toString(), { waitUntil: "networkidle" });

  await page.getByTestId("card-rsvp").first().click();
  await page.getByTestId("card-rsvp").first().getByText("Going", { exact: true }).waitFor();
  await page.getByTestId("card-rsvp").first().click();
  await page.getByTestId("card-rsvp").first().getByText("RSVP", { exact: true }).waitFor();
  ok("a second card click withdraws the RSVP");
  await page.setViewportSize({ width: 1280, height: 800 });

  // A signed-in member is not a collective builder: direct event controls
  // must not be offered. The public proposal form stays available.
  step = "ordinary member sees proposal, not direct management";
  await signInBrowser(context, target, "mock-member");
  await page.reload({ waitUntil: "networkidle" });
  await page.getByText("Hosting something during COhere? Propose it for the calendar.", { exact: true }).waitFor();
  if (await page.getByText(/You don.t need an account/).count()) fail("signed-in member sees accountless copy");
  await page.getByRole("link", { name: "Propose an event" }).first().waitFor();
  if (await page.getByRole("button", { name: "Add an event" }).count()) fail("member was offered direct event creation");
  if (await page.getByRole("button", { name: "Edit", exact: true }).count()) fail("member was offered event editing");
  await page.getByRole("button", { name: /^(En\/Es|Es)$/ }).filter({ visible: true }).click();
  await page.getByText("¿Organizas algo durante COhere? Proponlo para el calendario.", { exact: true }).waitFor();
  await page.getByRole("button", { name: /^(Es\/En|En)$/ }).filter({ visible: true }).click();
  ok("ordinary member sees bilingual proposal callout, not Add/Edit/Cancel event");
  // Hidden controls are courtesy; a direct write must still be refused.
  const memberWrite = await page.evaluate(async () => {
    const res = await fetch("/xrpc/social.scenius.createEvent", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authority: "did:plc:mockscene", rkey: "member-try", name: "Member try", startsAt: "2030-01-01T18:00:00Z" }),
    });
    return res.status;
  });
  if (memberWrite !== 403) fail(`member direct createEvent answered ${memberWrite}, expected 403`);
  await page.getByRole("link", { name: "Propose an event" }).first().click();
  await page.waitForURL(/\/propose$/);
  await page.getByRole("heading").first().waitFor();
  ok("member direct write is refused (403) and the proposal page loads");
  await page.goto(new URL("/calendar", target).toString(), { waitUntil: "networkidle" });
  await signInBrowser(context, target, "sess-1");
  await page.reload({ waitUntil: "networkidle" });

  // ── 4. Create an event ────────────────────────────────────────────────────
  step = "create event";
  await page.getByRole("button", { name: "Add an event" }).click();
  await page.getByLabel("Event name").fill(eventName);
  // Put this event BEFORE the seven-day seed. This exercises the ordering
  // that broke the old .last() Edit/Cancel locators as the clock advanced.
  const starts = new Date(Date.now() + 2 * 24 * 3600 * 1000);
  const ends = new Date(starts.getTime() + 2 * 3600 * 1000);
  await page.getByLabel("Starts").fill(starts.toISOString().slice(0, 16));
  await page.getByLabel("Ends").fill(ends.toISOString().slice(0, 16));
  await page.getByLabel("Description").fill("Created by the e2e test.");
  await page.getByLabel("Place name").fill("Mock Hall");
  await page.getByLabel("Street address").fill("100 Mock St");
  await page.getByRole("button", { name: "Create event" }).click();
  await page.getByText(eventName).waitFor({ timeout: 10_000 });
  ok("createEvent landed under the collective and the calendar refetched it");

  // ── 5. Edit it ────────────────────────────────────────────────────────────
  step = "edit event";
  const cardFor = name => page.getByTestId("event-card").filter({
    has: page.getByRole("link", { name, exact: true }),
  });
  await cardFor(eventName).getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Event name").waitFor();
  if (await page.getByLabel("Event name").inputValue() !== eventName) throw new Error("Edit opened the wrong event");
  await page.getByLabel("Event name").fill(`${eventName} (edited)`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText(`${eventName} (edited)`).waitFor({ timeout: 10_000 });
  ok("updateEvent round-tripped (prefill + rename visible)");

  // ── 6. Cancel (delete) it ─────────────────────────────────────────────────
  step = "delete event";
  page.once("dialog", (dialog) => dialog.accept());
  await cardFor(`${eventName} (edited)`).getByRole("button", { name: "Cancel event", exact: true }).click();
  await page
    .getByText(`${eventName} (edited)`)
    .waitFor({ state: "detached", timeout: 10_000 });
  await cardFor("Seed Gathering").waitFor();
  const seedResponse = await context.request.get(new URL("/api/events/did:plc:mockscene/ev-seed1", target).href);
  if (!seedResponse.ok() || (await seedResponse.json()).event?.name !== "Seed Gathering") throw new Error("Edit/delete changed the seed event");
  ok("deleteEvent removed only the created event; the seed is still readable");

  // ── 7. Spanish ────────────────────────────────────────────────────────────
  step = "spanish";
  await page.getByRole("button", { name: /^(En\/Es|Es)$/ }).first().click();
  await page.getByRole("button", { name: "Añadir un evento" }).waitFor();
  ok("ES toggle: hosting strings render in Spanish");
  // The site remembers the choice; the steps below read English, so forget it for their page loads.
  await page.evaluate(() => localStorage.removeItem("cohere-language"));

  // ── 8. Sign out & event return path ───────────────────────────────────────
  step = "sign out";
  await page.getByRole("button", { name: "tester.mock.test", exact: true }).click();
  await page.getByRole("menuitem", { name: "Cerrar sesión" }).click();
  await page.getByRole("button", { name: "Iniciar sesión", exact: true }).waitFor({
    timeout: 10_000,
  });
  ok("POST /techne/signout cleared the session; Sign in is back");

  step = "event return path through Techne OAuth";
  const eventReturnPath = "/events/did:plc:mockscene/ev-seed1";
  await page.goto(new URL(eventReturnPath, target).href, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Seed Gathering", exact: true }).waitFor();
  await page.getByRole("button", { name: "Sign in", exact: true }).first().click();
  await page.getByRole("dialog").getByTestId("techne-signin-submit").click();
  await page.locator('a[data-persona="tester.mock.test"]').waitFor({ timeout: 10_000 });
  await page.locator('a[data-persona="tester.mock.test"]').click();
  await page.waitForURL(url => decodeURIComponent(url.pathname) === eventReturnPath, { timeout: 15_000 });
  await page.getByRole("heading", { name: "Seed Gathering", exact: true }).waitFor();
  await page.getByTestId("nav-handle").first().waitFor();
  ok("an explicit event return path survives the Techne OAuth round-trip");
} catch (error) {
  console.error(error);
  console.error("Current URL:", page.url());
  fail(error.message.split("\n")[0]);
} finally {
  await browser.close();
}

if (failures.length) {
  process.exit(1);
}
console.log("regenOS e2e passed.");
