import "server-only";
import { Pool } from "pg";
import { attachDatabasePool } from "@vercel/functions";

/** Runs one SQL statement and returns its rows. */
export type Query = <T = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

interface Driver {
  query: Query;
  /** Runs fn inside BEGIN/COMMIT on a single connection. */
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
}

// Tables are created on first use, so a fresh Neon database needs no setup step.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS chat_users (
     id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     token_hash      text NOT NULL,
     gender          text NOT NULL CHECK (gender IN ('man', 'woman')),
     status          text NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'waiting', 'chatting')),
     room_id         uuid,
     last_partner_id uuid,
     waiting_since   timestamptz,
     last_seen       timestamptz NOT NULL DEFAULT now(),
     created_at      timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS chat_users_waiting_idx
     ON chat_users (gender, waiting_since) WHERE status = 'waiting'`,
  `CREATE TABLE IF NOT EXISTS chat_rooms (
     id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     man_id       uuid NOT NULL,
     woman_id     uuid NOT NULL,
     created_at   timestamptz NOT NULL DEFAULT now(),
     ended_at     timestamptz,
     ended_reason text
   )`,
  `CREATE TABLE IF NOT EXISTS chat_messages (
     id         bigserial PRIMARY KEY,
     room_id    uuid NOT NULL REFERENCES chat_rooms (id) ON DELETE CASCADE,
     sender_id  uuid NOT NULL,
     body       text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS chat_messages_room_idx ON chat_messages (room_id, id)`,
];

const SCHEMA_LOCK = 727000;

async function pgDriver(url: string): Promise<Driver> {
  const pool = new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 10_000 });
  // On Vercel (Fluid compute) this closes idle connections before the instance is suspended.
  attachDatabasePool(pool);
  return {
    query: async (text, params) => (await pool.query(text, params as unknown[])).rows,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(async (text, params) => (await client.query(text, params as unknown[])).rows);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/** In-memory Postgres for local development when DATABASE_URL is not set. */
async function pgliteDriver(): Promise<Driver> {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  return {
    query: async (text, params) => (await db.query(text, params as unknown[])).rows as never,
    tx: (fn) => db.transaction((t) => fn(async (text, params) => (await t.query(text, params as unknown[])).rows as never)),
  };
}

async function createDriver(): Promise<Driver> {
  const url = process.env.DATABASE_URL;
  let driver: Driver;
  if (url) {
    driver = await pgDriver(url);
  } else if (process.env.NODE_ENV !== "production") {
    console.warn("[db] DATABASE_URL is not set: using an in-memory database (data is lost on restart).");
    driver = await pgliteDriver();
  } else {
    throw new Error("DATABASE_URL is not set");
  }
  await driver.tx(async (q) => {
    await q("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK]);
    for (const statement of SCHEMA) await q(statement);
  });
  return driver;
}

// Kept on globalThis so dev hot-reloads reuse the same pool / in-memory database.
const g = globalThis as unknown as { __chatDb?: Promise<Driver> };

function driver(): Promise<Driver> {
  if (!g.__chatDb) {
    g.__chatDb = createDriver().catch((err) => {
      g.__chatDb = undefined;
      throw err;
    });
  }
  return g.__chatDb;
}

export const query: Query = async (text, params) => (await driver()).query(text, params);
export const tx = async <T>(fn: (q: Query) => Promise<T>): Promise<T> => (await driver()).tx(fn);
