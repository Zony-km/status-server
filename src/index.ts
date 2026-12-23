import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { createPool, type Pool } from "./db/pool.js";
import { migrate } from "./db/migrate.js";
import { queryHistory, RANGE_KEYS, type RangeKey } from "./history/query.js";
import { Recorder } from "./history/recorder.js";
import { Collector } from "./metrics/collector.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
const collector = new Collector();

type DbState = "disabled" | "connecting" | "ok" | "error";
let dbState: DbState = config.historyEnabled ? "connecting" : "disabled";
let pool: Pool | null = null;
let recorder: Recorder | null = null;

// Web UI (HTML/JS/CSS from the public/ folder)
await app.register(fastifyStatic, { root: join(__dirname, "..", "public") });

// Chart.js served from node_modules: no CDN, so the dashboard works without internet access.
await app.register(fastifyStatic, {
  root: join(__dirname, "..", "node_modules", "chart.js", "dist"),
  prefix: "/vendor/chart.js/",
  decorateReply: false,
});

// Current metrics as JSON
app.get("/api/metrics", async (_req, reply) => {
  const snapshot = collector.getLatest();
  if (!snapshot) return reply.code(503).send({ error: "No samples yet" });
  return snapshot;
});

// Aggregated history. Fastify validates `range` against the schema before the handler runs.
app.get<{ Querystring: { range: RangeKey } }>(
  "/api/history",
  {
    schema: {
      querystring: {
        type: "object",
        properties: { range: { type: "string", enum: RANGE_KEYS, default: "1h" } },
        additionalProperties: false,
      },
    },
  },
  async (req, reply) => {
    if (!pool || dbState !== "ok") {
      const reason = dbState === "disabled" ? "History is disabled (no database configured)" : "Database unavailable";
      return reply.code(503).send({ error: reason, database: dbState });
    }
    return queryHistory(pool, req.query.range);
  },
);

// Health check: healthy if the last sample is less than 3 intervals old.
// The database is reported but doesn't make the app unhealthy: live metrics still work without it.
app.get("/health", async (_req, reply) => {
  const ageMs = collector.getSampleAgeMs();
  const ok = ageMs < config.sampleIntervalMs * 3;
  const database = dbState === "ok" && recorder && !recorder.isHealthy() ? "error" : dbState;
  return reply
    .code(ok ? 200 : 503)
    .send({ ok, lastSampleAgeMs: Number.isFinite(ageMs) ? ageMs : null, database });
});

/** Runs migrations and starts recording. Retries with exponential backoff (1 s, 2 s, 4 s... max 30 s). */
async function connectDatabase(attempt = 1): Promise<void> {
  if (!pool) return;
  try {
    const applied = await migrate(pool, config.migrationsDir);
    if (applied.length) app.log.info(`Applied migrations: ${applied.join(", ")}`);
    dbState = "ok";
    recorder = new Recorder(pool, collector, config, app.log);
    recorder.start();
  } catch (err) {
    dbState = "error";
    const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1));
    app.log.warn(`Database not ready (attempt ${attempt}): ${(err as Error).message}. Retrying in ${delay / 1000} s`);
    setTimeout(() => void connectDatabase(attempt + 1), delay);
  }
}

async function main() {
  await collector.start();
  await app.listen({ port: config.port, host: "0.0.0.0" });
  app.log.info(`Measuring disks: ${config.disks.map((d) => `${d.name}=${d.path}`).join(", ")}`);

  if (config.historyEnabled) {
    pool = createPool();
    // Without this listener, an idle client losing its connection would crash the process.
    pool.on("error", (err) => app.log.error({ err }, "PostgreSQL pool error"));
    void connectDatabase();
  } else {
    app.log.info("PGHOST not set: history disabled, serving live metrics only");
  }
}

// Graceful shutdown: Docker sends SIGTERM when stopping the container.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    app.log.info(`Received ${signal}, shutting down...`);
    collector.stop();
    recorder?.stop();
    await app.close();
    await pool?.end();
    process.exit(0);
  });
}

main().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
