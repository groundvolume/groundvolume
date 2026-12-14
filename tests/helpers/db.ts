// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createPgliteDb, createPostgresDb, type Db } from "../../src/db";

let current: Db | null = null;

/**
 * Database for a test. By default an in-process embedded Postgres (fast, no setup). Set TEST_DATABASE_URL to run the
 * same suite against a REAL Postgres server, which is how row locking, concurrency and the `pg` driver are verified:
 *
 *   docker run -d --name gv-testpg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16
 *   TEST_DATABASE_URL=postgres://postgres:test@localhost:54329/postgres npm test
 *
 * With a real server each call wipes the `public` schema, so point it at a throwaway database only.
 */
export async function createTestDb(): Promise<Db> {
  if (current) {
    await current.close().catch(() => undefined);
    current = null;
  }
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return (current = await createPgliteDb());
  const db = createPostgresDb(url);
  await db.query("DROP SCHEMA IF EXISTS public CASCADE");
  await db.query("CREATE SCHEMA public");
  return (current = db);
}
