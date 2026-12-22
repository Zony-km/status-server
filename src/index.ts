import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { Collector } from "./metrics/collector.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
const collector = new Collector();

// Web UI (HTML/JS/CSS from the public/ folder)
await app.register(fastifyStatic, {
  root: join(__dirname, "..", "public"),
});

// Current metrics as JSON
app.get("/api/metrics", async (_req, reply) => {
  const snapshot = collector.getLatest();
  if (!snapshot) return reply.code(503).send({ error: "No samples yet" });
  return snapshot;
});

// Health check: healthy if the last sample is less than 3 intervals old.
app.get("/health", async (_req, reply) => {
  const ageMs = collector.getSampleAgeMs();
  const ok = ageMs < config.sampleIntervalMs * 3;
  return reply.code(ok ? 200 : 503).send({ ok, lastSampleAgeMs: Number.isFinite(ageMs) ? ageMs : null });
});

async function main() {
  await collector.start();
  await app.listen({ port: config.port, host: "0.0.0.0" });
  app.log.info(`Measuring disks: ${config.disks.map((d) => `${d.name}=${d.path}`).join(", ")}`);
}

// Graceful shutdown: Docker sends SIGTERM when stopping the container.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    app.log.info(`Received ${signal}, shutting down...`);
    collector.stop();
    await app.close();
    process.exit(0);
  });
}

main().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
