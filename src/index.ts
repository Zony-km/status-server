import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AlertEngine, describeDowntime } from "./alerts/engine.js";
import { Heartbeat } from "./alerts/heartbeat.js";
import { DiscordNotifier, LogNotifier } from "./alerts/notifier.js";
import { PgAlertStore } from "./alerts/store.js";
import { config } from "./config.js";
import { createPool, type Pool } from "./db/pool.js";
import { DockerClient } from "./docker/client.js";
import { DockerMonitor } from "./docker/monitor.js";
import { migrate } from "./db/migrate.js";
import { queryHistory, RANGE_KEYS, type RangeKey } from "./history/query.js";
import { Recorder } from "./history/recorder.js";
import { LiveHub } from "./live/hub.js";
import { Collector } from "./metrics/collector.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
const collector = new Collector();
const docker = config.dockerHost ? new DockerMonitor(new DockerClient(config.dockerHost), config.dockerIntervalMs) : null;

type DbState = "disabled" | "connecting" | "ok" | "error";
let dbState: DbState = config.historyEnabled ? "connecting" : "disabled";
let pool: Pool | null = null;
let recorder: Recorder | null = null;

/** Database state as seen by the outside: "ok" only if the last write actually worked. */
const databaseStatus = (): DbState => (dbState === "ok" && recorder && !recorder.isHealthy() ? "error" : dbState);

// ---------- Alerts ----------
const hostname = () => collector.getLatest()?.hostname ?? "zony-server";
const notifier = config.discordWebhookUrl
  ? new DiscordNotifier(config.discordWebhookUrl, hostname, app.log)
  : new LogNotifier(app.log);
const alerts = new AlertEngine(notifier, {
  thresholds: config.alertThresholds,
  reminderMs: config.alertReminderMs,
  log: app.log,
});
// Re-evaluate the rules whenever new data arrives (every 2 s for metrics, every 5 s for containers).
const evaluateAlerts = () =>
  alerts.evaluate({ snapshot: collector.getLatest(), containers: docker?.getLatest() ?? null, database: databaseStatus() });
collector.on("sample", evaluateAlerts);
docker?.on("containers", evaluateAlerts);

const heartbeat = config.heartbeatUrl
  ? new Heartbeat(config.heartbeatUrl, config.heartbeatIntervalMs, () => collector.getSampleAgeMs() < config.sampleIntervalMs * 3, app.log)
  : null;

const hub = new LiveHub(collector, undefined, docker, alerts);

// Web UI (HTML/JS/CSS from the public/ folder)
await app.register(fastifyStatic, { root: join(__dirname, "..", "public") });

// Chart.js served from node_modules: no CDN, so the dashboard works without internet access.
await app.register(fastifyStatic, {
  root: join(__dirname, "..", "node_modules", "chart.js", "dist"),
  prefix: "/vendor/chart.js/",
  decorateReply: false,
});

// WebSocket support. maxPayload: browsers only send tiny pings, so anything above 1 KB is rejected.
await app.register(fastifyWebsocket, { options: { maxPayload: 1024 } });

// Live stream: the browser opens one connection and the server pushes every new sample.
// It starts as a normal HTTP GET with "Upgrade: websocket"; the server answers 101 Switching Protocols.
app.get("/ws", { websocket: true }, (socket) => hub.add(socket));

// Current metrics as JSON (still useful for scripts and as the UI's fallback)
app.get("/api/metrics", async (_req, reply) => {
  const snapshot = collector.getLatest();
  if (!snapshot) return reply.code(503).send({ error: "No samples yet" });
  return snapshot;
});

// Docker containers (latest poll). Also pushed over the WebSocket.
app.get("/api/containers", async (_req, reply) => {
  if (!docker) return reply.code(503).send({ error: "Container monitoring is disabled (DOCKER_HOST not set)" });
  return docker.getLatest() ?? reply.code(503).send({ error: "No data yet" });
});

// Active alerts and recent alert history. Also pushed over the WebSocket.
app.get("/api/alerts", async () => alerts.snapshot());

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
  const database = databaseStatus();
  return reply
    .code(ok ? 200 : 503)
    .send({
      ok,
      lastSampleAgeMs: Number.isFinite(ageMs) ? ageMs : null,
      database,
      docker: docker ? (docker.getLatest()?.status ?? "connecting") : "disabled",
      viewers: hub.viewers,
      alerts: { firing: alerts.snapshot().active.length, notifier: notifier.status().status },
    });
});

/** Runs migrations and starts recording. Retries with exponential backoff (1 s, 2 s, 4 s... max 30 s). */
async function connectDatabase(attempt = 1): Promise<void> {
  if (!pool) return;
  try {
    const applied = await migrate(pool, config.migrationsDir);
    if (applied.length) app.log.info(`Applied migrations: ${applied.join(", ")}`);
    dbState = "ok";

    // Before recording again: how old is the newest sample? A big gap means we were down.
    const { rows } = await pool.query<{ last: Date | null }>("SELECT max(ts) AS last FROM samples");
    const snapshot = collector.getLatest();
    if (rows[0]?.last && snapshot) {
      const notice = describeDowntime(rows[0].last.getTime(), Date.now(), snapshot.uptimeSeconds, snapshot.hostname);
      if (notice) alerts.info(notice.title, notice.detail);
    }

    await alerts.attachStore(new PgAlertStore(pool));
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
  hub.start();
  docker?.start();
  alerts.start();
  heartbeat?.start();
  if (!config.discordWebhookUrl) app.log.info("DISCORD_WEBHOOK_URL not set: alerts are shown on the dashboard only");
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
    hub.stop();
    docker?.stop();
    alerts.stop();
    heartbeat?.stop();
    recorder?.stop();
    // Give alerts that were just raised a chance to reach Discord and the database.
    await Promise.all([notifier.flush(3000), alerts.idle()]);
    await app.close();
    await pool?.end();
    process.exit(0);
  });
}

main().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
