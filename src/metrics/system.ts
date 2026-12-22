import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

/** /proc/uptime: "35296.53 70223.41" -> seconds since the system booted. */
export function parseUptime(text: string): number {
  return Math.floor(Number(text.trim().split(/\s+/)[0] ?? 0));
}

export async function readUptime(procPath: string): Promise<number> {
  return parseUptime(await readFile(join(procPath, "uptime"), "utf8"));
}

/**
 * Inside a container, os.hostname() returns the container ID.
 * To show "zony-server" we read the host's /etc/hostname, mounted read-only.
 */
export async function readHostname(hostnameFile: string): Promise<string> {
  try {
    const name = (await readFile(hostnameFile, "utf8")).trim();
    if (name) return name;
  } catch {
    // file not mounted: fall back to the container's hostname
  }
  return hostname();
}
