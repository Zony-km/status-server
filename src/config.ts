import { fileURLToPath } from "node:url";

// Configuration read from environment variables.
// This way the same Docker image runs on the Mac and on the server without code changes.

function parseDisks(raw: string): { name: string; path: string }[] {
  // Format: "Name:/path,OtherName:/other/path"
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(":");
      if (idx === -1) return { name: entry, path: entry };
      return { name: entry.slice(0, idx), path: entry.slice(idx + 1) };
    });
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  /** How often a metrics sample is taken (live view). */
  sampleIntervalMs: Number(process.env.SAMPLE_INTERVAL_MS ?? 2000),
  /** Location of /proc. Tests can point it to a fake folder. */
  procPath: process.env.PROC_PATH ?? "/proc",
  /** Location of /sys (temperatures come from here). */
  sysPath: process.env.SYS_PATH ?? "/sys",
  /** File with the server's real name (mounted from the host). */
  hostnameFile: process.env.HOSTNAME_FILE ?? "/host/etc/hostname",
  /** Disks to measure. Each path must live on the filesystem you want to measure. */
  disks: parseDisks(process.env.DISKS ?? "Container:/"),

  /** History is enabled only when a database is configured (PGHOST is set). */
  historyEnabled: Boolean(process.env.PGHOST),
  /** How often a sample is written to PostgreSQL. */
  persistIntervalMs: Number(process.env.PERSIST_INTERVAL_MS ?? 10_000),
  /** Samples older than this are deleted. */
  retentionDays: Number(process.env.RETENTION_DAYS ?? 7),
  /**
   * Docker Engine API base URL, normally the socket proxy (http://docker-proxy:2375).
   * The container card is disabled when it's not set.
   */
  dockerHost: process.env.DOCKER_HOST?.replace(/^tcp:\/\//, "http://") ?? null,
  /** How often containers are polled. */
  dockerIntervalMs: Number(process.env.DOCKER_INTERVAL_MS ?? 5000),
  /** Discord webhook for alerts. Without it, alerts only show on the dashboard. */
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || null,
  /** Alert thresholds (they resolve again 5 units below, to avoid flapping). */
  alertThresholds: {
    cpuTempC: Number(process.env.ALERT_CPU_TEMP || 80),
    nvmeTempC: Number(process.env.ALERT_NVME_TEMP || 65),
    memoryPct: Number(process.env.ALERT_MEMORY_PCT || 90),
    diskPct: Number(process.env.ALERT_DISK_PCT || 85),
  },
  /** If an alert keeps firing, remind once every this many hours. */
  alertReminderMs: Number(process.env.ALERT_REMINDER_HOURS || 6) * 60 * 60 * 1000,
  /** Optional dead man's switch URL (e.g. healthchecks.io), pinged every minute while healthy. */
  heartbeatUrl: process.env.HEARTBEAT_URL || null,
  heartbeatIntervalMs: Number(process.env.HEARTBEAT_INTERVAL_MS || 60_000),
  /** Folder with the .sql migration files. */
  migrationsDir: process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../migrations", import.meta.url)),
};

export { parseDisks };
