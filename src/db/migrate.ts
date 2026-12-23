import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "./pool.js";

/** Arbitrary number shared by every instance that may run migrations at the same time. */
const MIGRATION_LOCK_ID = 727_001;

/**
 * Keeps only files named like "001_description.sql", in the order they must run.
 * Zero-padded numbers matter: as plain strings, "10_x" would sort before "2_x".
 */
export function sortMigrations(files: string[]): string[] {
  return files.filter((f) => /^\d+_[\w-]+\.sql$/.test(f)).sort();
}

/**
 * A tiny migration runner:
 *  1. Takes an advisory lock so two containers starting at once can't migrate twice.
 *  2. Records applied files in schema_migrations.
 *  3. Runs each pending file inside a transaction: it applies completely or not at all.
 * Returns the files applied in this run.
 */
export async function migrate(pool: Pool, dir: string): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ version: string }>("SELECT version FROM schema_migrations");
    const applied = new Set(rows.map((r) => r.version));
    const pending = sortMigrations(await readdir(dir)).filter((f) => !applied.has(f));

    for (const file of pending) {
      const sql = await readFile(join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
    return pending;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch(() => {});
    client.release();
  }
}
