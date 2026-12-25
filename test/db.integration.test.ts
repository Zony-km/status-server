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
  await pool.query("DROP TABLE IF EXISTS samples, schema_migrations, alert_state, alert_events");
});

after(async () => {
  await pool?.end();
});

test("migrations apply once and are idempotent", { skip }, async () => {
  assert.deepEqual(await migrate(pool, migrationsDir), ["001_create_samples.sql", "002_create_alerts.sql"]);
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

test("PgAlertStore: firing alerts are upserted, loaded and deleted", { skip }, async () => {
  const { PgAlertStore } = await import("../src/alerts/store.js");
  const store = new PgAlertStore(pool);
  const alert = {
    key: "cpu-temp", title: "CPU temperature high", severity: "critical" as const, detail: "CPU at 85 °C",
    firedAt: "2026-12-24T12:00:00.000Z", lastNotifiedAt: "2026-12-24T12:00:00.000Z",
  };
  await store.saveFiring(alert);
  await store.saveFiring({ ...alert, detail: "CPU at 88 °C", lastNotifiedAt: "2026-12-24T18:00:00.000Z" }); // upsert
  const loaded = await store.loadFiring();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]!.detail, "CPU at 88 °C");
  assert.equal(loaded[0]!.lastNotifiedAt, "2026-12-24T18:00:00.000Z");
  await store.deleteFiring("cpu-temp");
  assert.deepEqual(await store.loadFiring(), []);
});

test("PgAlertStore: events come back newest first, old ones are pruned, bad values are rejected", { skip }, async () => {
  const { PgAlertStore } = await import("../src/alerts/store.js");
  const store = new PgAlertStore(pool);
  await pool.query("TRUNCATE alert_events");
  const ev = (title: string, createdAt: string) => ({ key: title, title, severity: "warning" as const, kind: "firing" as const, detail: "d", createdAt });
  await store.addEvent(ev("old", "2026-01-01T00:00:00.000Z"));
  await store.addEvent(ev("a", new Date(Date.now() - 60_000).toISOString()));
  await store.addEvent(ev("b", new Date().toISOString()));
  assert.deepEqual((await store.recentEvents(10)).map((e) => e.title), ["b", "a", "old"]);
  await store.pruneEvents(30);
  assert.deepEqual((await store.recentEvents(10)).map((e) => e.title), ["b", "a"]);
  // The CHECK constraint in the migration protects the table from typos in the code
  await assert.rejects(store.addEvent({ ...ev("x", new Date().toISOString()), kind: "exploded" as any }));
});
