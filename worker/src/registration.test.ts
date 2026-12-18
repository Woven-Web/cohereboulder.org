import { beforeEach, expect, it, vi } from "vitest";
vi.hoisted(() => { vi.stubGlobal("caches", { default: { delete: vi.fn() } }); });
import { handleMyRegistration } from "./registration";
import { seedTechneSession, testD1 } from "./test-d1";

let db: ReturnType<typeof testD1>;

function makeEnv() {
  return {
    REGENOS_LOGIN_ENABLED: "true",
    REGENOS_BASE_URL: "https://regen.test",
    cohere: db as unknown as D1Database,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db = testD1(["../schema.sql"]);
  db.raw
    .prepare(
      `INSERT INTO people (id, email, name, phone, orgs, subscribed, unsubscribe_token, source, created_at, updated_at)
       VALUES ('p-1', 'verified@test.com', 'A', NULL, NULL, 1, 'tok-1', 'form:register-2026', 'x', 'x')`,
    )
    .run();
});

it.each([true, false])("returns only the caller's registration: %s", async (registered) => {
  if (registered) {
    db.raw
      .prepare(
        `INSERT INTO submissions (id, person_id, form_slug, event, data, created_at, updated_at)
         VALUES ('s-1', 'p-1', 'register-2026', 'october2026', '{}', 'x', 'x')`,
      )
      .run();
  }
  const cookie = await seedTechneSession(db, { did: "did:plc:me", email: "verified@test.com", emailConfirmed: true });
  const req = new Request("https://cohere.test/api/me/registration?email=other@test.com", {
    headers: { Cookie: `${cookie}; cohere_session=private` },
  });
  const response = await handleMyRegistration(req, makeEnv() as never);
  expect(await response.json()).toEqual({ registered });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

it.each([
  { did: "did:plc:me" },
  { did: "did:plc:me", email: "x@test.com", emailConfirmed: false },
  { did: "did:plc:me", email: "x@test.com", emailConfirmed: true, homeAccount: false },
])("keeps unknown or unconfirmed email private", async (data) => {
  const cookie = await seedTechneSession(db, data);
  const req = new Request("https://cohere.test/api/me/registration", { headers: { Cookie: cookie } });
  expect(await (await handleMyRegistration(req, makeEnv() as never)).json()).toEqual({ registered: null });
});

it("rejects anonymous callers", async () => {
  const req = new Request("https://cohere.test/api/me/registration");
  expect((await handleMyRegistration(req, makeEnv() as never)).status).toBe(401);
});
