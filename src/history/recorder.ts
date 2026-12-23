import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "../db/pool.js";
import type { Collector } from "../metrics/collector.js";
import { pickCpuTemp, pickNvmeTemp } from "./sensors.js";

const PRUNE_EVERY_MS = 60 * 60 * 1000; // once per hour

/**
 * Persists the collector's latest sample every `persistIntervalMs` and deletes
 * rows older than `retentionDays` once per hour.
 *
 * The collector samples every 2 s for the live view, but history only needs a point
 * every 10 s: same trends, 5x fewer rows.
 */
export class Recorder {
  private timers: NodeJS.Timeout[] = [];
  private lastWriteOk = false;

  constructor(
    private readonly pool: Pool,
    private readonly collector: Collector,
    private readonly opts: { persistIntervalMs: number; retentionDays: number },
    private readonly log: FastifyBaseLogger,
  ) {}

  start(): void {
    void this.persist();
    void this.prune();
    this.timers.push(setInterval(() => void this.persist(), this.opts.persistIntervalMs));
    this.timers.push(setInterval(() => void this.prune(), PRUNE_EVERY_MS));
  }

  stop(): void {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  /** True if the most recent write to the database succeeded. */
  isHealthy(): boolean {
    return this.lastWriteOk;
  }

  async persist(): Promise<void> {
    const s = this.collector.getLatest();
    if (!s) return;
    try {
      await this.pool.query(
        `INSERT INTO samples (ts, cpu_usage, load_1m, mem_used_bytes, mem_total_bytes,
                              swap_used_bytes, cpu_temp_c, nvme_temp_c)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (ts) DO NOTHING`,
        [
          s.timestamp,
          s.cpu.usage,
          s.cpu.loadAvg[0],
          s.memory.usedBytes,
          s.memory.totalBytes,
          s.memory.swapUsedBytes,
          pickCpuTemp(s.temperatures),
          pickNvmeTemp(s.temperatures),
        ],
      );
      if (!this.lastWriteOk) this.log.info("Recording history to PostgreSQL");
      this.lastWriteOk = true;
    } catch (err) {
      // A database hiccup must never take down the live dashboard: log it and retry next tick.
      if (this.lastWriteOk) this.log.error({ err }, "Failed to persist sample");
      this.lastWriteOk = false;
    }
  }

  async prune(): Promise<void> {
    try {
      const res = await this.pool.query("DELETE FROM samples WHERE ts < now() - make_interval(days => $1)", [
        this.opts.retentionDays,
      ]);
      if (res.rowCount) this.log.info(`Pruned ${res.rowCount} samples older than ${this.opts.retentionDays} days`);
    } catch (err) {
      this.log.error({ err }, "Failed to prune old samples");
    }
  }
}
