// Read-only browser & endpoint checks; never submits forms or sends email.
import assert from "node:assert/strict";
import { chromium } from "playwright";
const base = process.argv[2];
assert.ok(base, "usage: node scripts/staging-smoke.mjs <url>");
const normalizedBase = base.replace(/\/+$/, "");

// Read-only OAuth client metadata and subscribable ICS feed checks.
const metaRes = await fetch(`${normalizedBase}/techne/client-metadata.json`);
assert.equal(metaRes.status, 200, "GET /techne/client-metadata.json status");
const meta = await metaRes.json();
assert.equal(
  meta.client_id,
  `${normalizedBase}/techne/client-metadata.json`,
  "client-metadata.json client_id",
);
console.log(`ok GET /techne/client-metadata.json: 200 client_id=${meta.client_id}`);

const icsRes = await fetch(`${normalizedBase}/calendar.ics`);
if (icsRes.status === 502) {
  // The Worker answers 502 only when it can't read the real scene upstream; that is not this deploy's fault.
  console.log("skip GET /calendar.ics: 502, upstream calendar unreachable");
} else {
  assert.equal(icsRes.status, 200, "GET /calendar.ics status");
  assert.match(icsRes.headers.get("content-type") ?? "", /text\/calendar/i, "GET /calendar.ics content-type");
  const icsBody = await icsRes.text();
  assert.match(icsBody, /^BEGIN:VCALENDAR\r?\n[\s\S]*END:VCALENDAR\r?\n?$/, "GET /calendar.ics is a VCALENDAR");
  // The feed keeps the collective's ended events, so the real scene's 2026 festival is always in it.
  assert.match(icsBody, /BEGIN:VEVENT/, "GET /calendar.ics BEGIN:VEVENT");
  console.log(`ok GET /calendar.ics: 200 text/calendar, ${(icsBody.match(/BEGIN:VEVENT/g) ?? []).length} events`);
}

const pages = [
  ["/", "Weaving Our Resilience", "Tejiendo Nuestra Resiliencia"],
  ["/events", "Boulder time", "Hora de Boulder"],
  ["/register", "Register", "Regístrate para recibir novedades"],
  ["/board", "This part of COhere is for members.", "Esta parte de COhere es para miembros."],
  ["/login", "Sign in with Techne", "Iniciar sesión con Techne"],
];

const browser = await chromium.launch();
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    for (const [path, enText, esText] of pages) {
      const response = await page.goto(new URL(path + "?look=classic", base).href, { waitUntil: "load" });
      assert.equal(response.status(), 200);
      await page.getByText(enText, { exact: false }).filter({ visible: true }).first().waitFor();
      if (path === "/register") await page.locator('input[type="email"]').first().waitFor();
      if (path === "/board") {
        await page.getByRole("button", { name: "Sign in" }).filter({ visible: true }).first().waitFor();
      }
      assert.equal(await page.getByText("Something went wrong").count(), 0);
      assert.deepEqual(errors, [], `${width} ${path}: page errors`);
      assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /scenius\.social/i, `${width} ${path} en: hosted suffix`);
      await page.getByRole("button", { name: /^(En\/Es|Es)$/ }).click();
      await page.getByText(esText, { exact: false }).filter({ visible: true }).first().waitFor();
      assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /scenius\.social/i, `${width} ${path} es: hosted suffix`);
      assert.deepEqual(errors, [], `${width} ${path} es: page errors`);
      await page.getByRole("button", { name: /^(Es\/En|En)$/ }).click();
      console.log(`ok ${width} ${path}: en/es rendered, 0 page errors, no hosted suffix`);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
