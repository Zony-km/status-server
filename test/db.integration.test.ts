// Integration tests against a real PostgreSQL. They only run when PGHOST is set:
//   PGHOST=localhost PGUSER=... PGPASSWORD=... PGDATABASE=... npm test
// Without a database they are reported as "skipped", so `npm test` still passes anywhere.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createPool, type Pool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { queryHistory } from "../src/history/query.js";

const skip = !process.env.PGHOST && "PGHOST not set";
const migrationsDir = fileURLToPath(new URL("../migrations", import.meta.url));
let pool: Pool;

before(async () => {
  if (skip) return;
  pool = createPool();
  await pool.query("DROP TABLE IF EXISTS samples, schema_migrations");
});

after(async () => {
  await pool?.end();
});

test("migrations apply once and are idempotent", { skip }, async () => {
  assert.deepEqual(await migrate(pool, migrationsDir), ["001_create_samples.sql"]);
  assert.deepEqual(await migrate(pool, migrationsDir), []);
});

test("queryHistory averages samples into buckets and keeps the peak", { skip }, async () => {
  await pool.query("TRUNCATE samples");
  // Two samples in the same 30 s bucket (CPU 10% and 30%), aligned to the bucket start
  await pool.query(`
    INSERT INTO samples (ts, cpu_usage, load_1m, mem_used_bytes, mem_total_bytes, swap_used_bytes, cpu_temp_c, nvme_temp_c)
    SELECT b, 10, 0.5, 4, 16, 0, 40, 30 FROM (SELECT date_bin('30 seconds', now() - interval '5 minutes', TIMESTAMPTZ '2000-01-01') AS b) x
    UNION ALL
    SELECT b + interval '10 seconds', 30, 0.5, 4, 16, 0, 50, 30 FROM (SELECT date_bin('30 seconds', now() - interval '5 minutes', TIMESTAMPTZ '2000-01-01') AS b) x
  `);
  // And one sample that is too old for the 1h range
  await pool.query(`
    INSERT INTO samples (ts, cpu_usage, load_1m, mem_used_bytes, mem_total_bytes, swap_used_bytes)
    VALUES (now() - interval '2 hours', 99, 1, 1, 16, 0)`);

  const res = await queryHistory(pool, "1h");
  assert.equal(res.bucketSeconds, 30);
  assert.equal(res.points.length, 1);
  const [p] = res.points;
  assert.equal(p!.cpu, 20); // average of 10 and 30
  assert.equal(p!.cpuMax, 30); // the peak is preserved
  assert.equal(p!.mem, 25); // 4 of 16 bytes
  assert.equal(p!.cpuTemp, 45);
  assert.equal(p!.cpuTempMax, 50);

  const week = await queryHistory(pool, "7d");
  assert.equal(week.points.length, 2); // the 2-hour-old sample shows up in the 7d range
});
