// A minimal in-memory D1 for unit tests, backed by node:sqlite (Node 22.5+).
// Only the surface the Worker uses: prepare().bind().run()/all()/first().
// D1's `?1`-style numbered parameters are SQLite-native, so the SQL runs
// unmodified — the point is to test the real statements, not a mock of them.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint };
  all(...params: unknown[]): Record<string, unknown>[];
}
interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => SqliteDb;
};

class Statement {
  constructor(
    private db: SqliteDb,
    private sql: string,
    private params: unknown[] = [],
  ) {}
  bind(...params: unknown[]) {
    return new Statement(this.db, this.sql, params);
  }
  async run() {
    const isQuery = /\bRETURNING\b/i.test(this.sql);
    if (isQuery) {
      const results = this.db.prepare(this.sql).all(...this.params);
      return { success: true, results, meta: { changes: results.length } };
    }
    const info = this.db.prepare(this.sql).run(...this.params);
    return { success: true, results: [], meta: { changes: Number(info.changes) } };
  }
  async all<T = Record<string, unknown>>() {
    const results = this.db.prepare(this.sql).all(...this.params) as T[];
    return { success: true, results, meta: { changes: 0 } };
  }
  async first<T = Record<string, unknown>>() {
    const rows = this.db.prepare(this.sql).all(...this.params) as T[];
    return rows[0] ?? null;
  }
}

export function testD1(schemaFiles: string[]) {
  const db = new DatabaseSync(":memory:");
  for (const file of schemaFiles) db.exec(readFileSync(new URL(file, import.meta.url), "utf8"));
  let batchTail: Promise<unknown> = Promise.resolve();
  return {
    prepare: (sql: string) => new Statement(db, sql),
    /** D1 batch() commits all statements or rolls the entire batch back. */
    batch(statements: Statement[]) {
      const run = async () => {
        db.exec("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      };
      // D1 serializes transactions, including concurrently submitted batches.
      const result = batchTail.then(run);
      batchTail = result.catch(() => {});
      return result;
    },
    /** Direct access for assertions. */
    raw: db,
  };
}

/** A KV stand-in with get/put/delete, enough for rateLimited(). */
export function testKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}

let cachedTestDpopJwk: string | null = null;
async function testDpopJwk(): Promise<string> {
  if (!cachedTestDpopJwk) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    cachedTestDpopJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
  }
  return cachedTestDpopJwk;
}

/** Seed a real Techne OAuth + web session into testD1 and return its Cookie header value. */
export async function seedTechneSession(
  db: ReturnType<typeof testD1>,
  opts: {
    did: string;
    handle?: string | null;
    email?: string | null;
    emailConfirmed?: boolean;
    homeAccount?: boolean;
    pdsUrl?: string;
    accessToken?: string;
    token?: string;
    expiresAt?: string;
  },
): Promise<string> {
  const token = opts.token ?? `test-sid-${opts.did.replace(/[^a-z0-9]/gi, "")}-${Math.random().toString(36).slice(2, 10)}0000000000000000000000`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const idHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = new Date().toISOString();
  const expiresAt = opts.expiresAt ?? new Date(Date.now() + 86_400_000).toISOString();
  const pds = opts.pdsUrl ?? "https://pds.test";
  const dpopJwk = await testDpopJwk();
  await db
    .prepare(
      `INSERT INTO techne_oauth_sessions
       (did, pds_url, issuer, token_endpoint, revocation_endpoint, access_token, refresh_token, expires_at, dpop_jwk, dpop_nonce, scope, handle, email, email_confirmed, home_account, updated_at)
       VALUES (?1, ?2, ?2, ?3, ?4, ?5, 'rt-test', ?6, ?7, NULL, 'atproto transition:email', ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(did) DO UPDATE SET
         pds_url = excluded.pds_url, access_token = excluded.access_token, expires_at = excluded.expires_at,
         handle = excluded.handle, email = excluded.email, email_confirmed = excluded.email_confirmed,
         home_account = excluded.home_account, updated_at = excluded.updated_at`,
    )
    .bind(
      opts.did,
      pds,
      `${pds}/oauth/token`,
      `${pds}/oauth/revoke`,
      opts.accessToken ?? `at-${opts.did}`,
      expiresAt,
      dpopJwk,
      opts.handle ?? null,
      opts.email ?? null,
      opts.emailConfirmed ?? Boolean(opts.email) ? 1 : 0,
      opts.homeAccount ?? true ? 1 : 0,
      now,
    )
    .run();
  await db
    .prepare(`INSERT OR REPLACE INTO techne_web_sessions (id_hash, did, handle, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(idHash, opts.did, opts.handle ?? null, now, expiresAt)
    .run();
  return `__Host-cohere_techne=${token}`;
}
