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
  /** Folder with the .sql migration files. */
  migrationsDir: process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../migrations", import.meta.url)),
};

export { parseDisks };
