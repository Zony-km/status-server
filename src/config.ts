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
  /** How often a metrics sample is taken. */
  sampleIntervalMs: Number(process.env.SAMPLE_INTERVAL_MS ?? 2000),
  /** Location of /proc. Tests can point it to a fake folder. */
  procPath: process.env.PROC_PATH ?? "/proc",
  /** Location of /sys (temperatures come from here). */
  sysPath: process.env.SYS_PATH ?? "/sys",
  /** File with the server's real name (mounted from the host). */
  hostnameFile: process.env.HOSTNAME_FILE ?? "/host/etc/hostname",
  /** Disks to measure. Each path must live on the filesystem you want to measure. */
  disks: parseDisks(process.env.DISKS ?? "Container:/"),
};

export { parseDisks };
