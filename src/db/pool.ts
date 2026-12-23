import pg from "pg";

/**
 * node-postgres reads the standard libpq environment variables on its own:
 * PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE.
 * Using them instead of a single DATABASE_URL means a password with special
 * characters (/, @, #...) never has to be URL-encoded.
 */
export function createPool(): pg.Pool {
  return new pg.Pool({
    max: 5, // a dashboard needs very few connections
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export type Pool = pg.Pool;
