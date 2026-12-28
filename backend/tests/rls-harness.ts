// From `rork skills backend-tests ts/rls-harness.ts`. Replays this folder's ../migrations in an in-memory
// Postgres (PGlite) with Supabase's roles and auth functions, so policy tests never reach the live database.
import { PGlite, type Extensions, type Results } from "@electric-sql/pglite";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Caller = { userId: string; claims?: Record<string, unknown> } | "anon";

export type TestQuery = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

const SUPABASE_SETUP = `
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

create schema extensions;
grant usage on schema extensions to anon, authenticated, service_role;

create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
create table auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb default '{}'::jsonb,
  created_at timestamptz default now()
);
create function auth.jwt() returns jsonb language sql stable as
  $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select auth.jwt() ->> 'role' $$;

create schema storage;
grant usage on schema storage to anon, authenticated, service_role;
create table storage.buckets (id text primary key, name text not null, public boolean default false);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text not null,
  owner uuid,
  owner_id text,
  created_at timestamptz default now()
);
alter table storage.objects enable row level security;
grant all on storage.buckets, storage.objects to anon, authenticated, service_role;
create function storage.foldername(name text) returns text[] language sql immutable as
  $$ select (string_to_array(name, '/'))[1:cardinality(string_to_array(name, '/')) - 1] $$;
`;

// The function Rork installs when Rork Auth is enabled on the backend.
const RORK_AUTH_SETUP = `
create function public.user_id() returns text language sql stable as
  $$ select nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::text $$;
`;

function migrationFiles(dir: string, only: readonly string[] | undefined): string[] {
  if (!existsSync(dir)) throw new Error(`No migrations folder at ${dir}`);
  const names = readdirSync(dir).filter((name) => name.endsWith(".sql"));
  const missing = (only ?? []).filter((name) => !names.includes(name));
  if (missing.length > 0) throw new Error(`No migration ${missing.join(", ")} in ${dir}`);
  return names
    .filter((name) => only === undefined || only.includes(name))
    .sort()
    .map((name) => join(dir, name));
}

/**
 * auth "rork": Rork Auth, policies use user_id() and user ids look like usr_xxx.
 * auth "supabase": native Supabase Auth, policies use auth.uid() and user ids are UUIDs with a row in auth.users.
 * setup: SQL run before the migrations replay. With `only`, it rebuilds the live tables, policies and grants.
 * only: replay just these migration files (names in the folder), for a folder that lacks part of the live history.
 * extensions: PGlite extensions a migration's CREATE EXTENSION needs, such as
 * `{ uuid_ossp }` from "@electric-sql/pglite/contrib/uuid_ossp"; without one, that statement fails.
 */
export async function createTestDatabase(options: {
  auth: "rork" | "supabase";
  migrationsDir?: string;
  setup?: string;
  only?: readonly string[];
  extensions?: Extensions;
}) {
  const db = new PGlite({ extensions: options.extensions });
  await db.exec("set search_path to public, extensions");
  await db.exec(SUPABASE_SETUP);
  if (options.auth === "rork") await db.exec(RORK_AUTH_SETUP);
  if (options.setup) await db.exec(options.setup);
  for (const file of migrationFiles(options.migrationsDir ?? join(import.meta.dir, "..", "migrations"), options.only)) {
    try {
      await db.exec(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`Migration ${file} failed in the test database: ${(error as Error).message}`);
    }
  }

  const rows = <T>(result: Results<T>) => result.rows;
  let queue: Promise<unknown> = Promise.resolve();
  // PGlite releases its lock between statements, so callers at once would share one transaction: run them in turn (2026-11-28).
  const insideCallback = new AsyncLocalStorage<boolean>();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    if (insideCallback.getStore()) {
      return Promise.reject(new Error("Inside a db.as callback, query with the q it passes, not db.as or db.admin."));
    }
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    /** Runs one statement as the table owner, like the service role key: RLS does not apply. Use it to seed rows. */
    admin: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      inTurn(async () => rows(await db.query<T>(sql, params))),

    /** Runs fn as a signed-in user or a signed-out visitor ("anon"), then rolls back everything fn changed. */
    as: <T>(caller: Caller, fn: (query: TestQuery) => Promise<T>): Promise<T> => inTurn(() => asCaller(caller, fn)),

    close: () => db.close(),
  };

  async function asCaller<T>(caller: Caller, fn: (query: TestQuery) => Promise<T>): Promise<T> {
    const claims =
      caller === "anon" ? { role: "anon" } : { ...caller.claims, sub: caller.userId, role: "authenticated" };
    await db.exec("begin");
    try {
      await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await db.exec(`set local role ${caller === "anon" ? "anon" : "authenticated"}`);
      return await insideCallback.run(true, () => fn(async (sql, params) => rows(await db.query(sql, params))));
    } finally {
      await db.exec("rollback");
    }
  }
}
