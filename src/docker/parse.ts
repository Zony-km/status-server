import type { ContainerInfo, DockerContainer, DockerStats, Health } from "./types.js";

/**
 * Coolify names containers like "zony-status-vde9gntjckor7sorjkgbtra-20261222T084658".
 * We strip the random resource ID and the deploy timestamp to show "zony-status".
 */
export function cleanName(container: Pick<DockerContainer, "Names">): string {
  const raw = (container.Names[0] ?? "").replace(/^\//, "");
  return raw.replace(/-[a-z0-9]{20,}(-\d{8}T\d{6})?$/, "") || raw;
}

/**
 * "ghcr.io/coollabsio/coolify:4.7.13@sha256:abc..." -> "coollabsio/coolify:4.7.13"
 * Coolify names the images it builds "<resource-id>_<service>:<git commit sha>":
 * "vde9gntjckor7sorjkgbtra_zony-status:8857aa7c..." -> "zony-status:8857aa7",
 * so you can tell which commit is running, just like `git log --oneline`.
 */
export function shortImage(image: string): string {
  const noDigest = image.split("@")[0] ?? image;
  const parts = noDigest.split("/");
  // Drop the registry host (it contains a dot or a port), keep "owner/name:tag".
  if (parts.length > 1 && /[.:]/.test(parts[0] ?? "")) parts.shift();
  let short = parts.join("/");
  short = short.replace(/^[a-z0-9]{20,}_/, ""); // Coolify resource ID prefix
  short = short.replace(/:([0-9a-f]{7})[0-9a-f]{33}$/, ":$1"); // full commit SHA -> short SHA
  return short.length > 40 ? `${short.slice(0, 37)}…` : short;
}

/**
 * Docker 29+ returns a structured Health field; older versions only have it
 * inside the Status text, so we fall back to parsing "(healthy)" / "(unhealthy)".
 */
export function healthOf(container: Pick<DockerContainer, "Health" | "Status" | "State">): Health {
  // A stopped container keeps the last health result it had (often "unhealthy" from the
  // moment it was killed). Health only means something while the container is running.
  if (container.State !== "running") return "none";
  const structured = container.Health?.Status;
  if (structured === "healthy" || structured === "unhealthy" || structured === "starting") return structured;
  if (structured === "none") return "none";
  if (/\(unhealthy\)/.test(container.Status)) return "unhealthy";
  if (/\(healthy\)/.test(container.Status)) return "healthy";
  if (/\(health: starting\)/.test(container.Status)) return "starting";
  return "none";
}

export interface CpuReading {
  container: number; // cpu_stats.cpu_usage.total_usage (nanoseconds)
  system: number; // cpu_stats.system_cpu_usage (nanoseconds, whole machine)
  cpus: number;
}

export function cpuReading(stats: DockerStats): CpuReading | null {
  const system = stats.cpu_stats.system_cpu_usage;
  if (!system) return null; // stopped containers report zeros
  return { container: stats.cpu_stats.cpu_usage.total_usage, system, cpus: stats.cpu_stats.online_cpus ?? 1 };
}

/**
 * Same formula as `docker stats`:
 *   (container CPU time used / total machine CPU time elapsed) × number of CPUs × 100
 * So a container using one full core shows 100%, two full cores 200%, and so on.
 */
export function cpuPercent(prev: CpuReading, curr: CpuReading): number | null {
  const dContainer = curr.container - prev.container;
  const dSystem = curr.system - prev.system;
  if (dSystem <= 0 || dContainer < 0) return null;
  return Math.round((dContainer / dSystem) * curr.cpus * 1000) / 10;
}

/**
 * Same as `docker stats`: usage minus the page cache that can be reclaimed
 * (inactive_file on cgroup v2, total_inactive_file on cgroup v1).
 */
export function memoryUsed(stats: DockerStats): number | null {
  const usage = stats.memory_stats.usage;
  if (usage === undefined) return null;
  const s = stats.memory_stats.stats ?? {};
  const cache = s.inactive_file ?? s.total_inactive_file ?? 0;
  return Math.max(0, usage - cache);
}

/** Problems first (unhealthy, then anything not running), then healthy/running ones, alphabetically. */
export function sortContainers(list: ContainerInfo[]): ContainerInfo[] {
  const rank = (c: ContainerInfo) =>
    c.health === "unhealthy" ? 0 : c.state === "restarting" || c.state === "dead" ? 1 : c.state !== "running" ? 3 : 2;
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
