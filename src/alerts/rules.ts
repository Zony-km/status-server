import type { ContainersSnapshot } from "../docker/types.js";
import { pickCpuTemp, pickNvmeTemp } from "../history/sensors.js";
import type { Snapshot } from "../types.js";
import type { Evaluation } from "./types.js";

export interface Thresholds {
  cpuTempC: number;
  nvmeTempC: number;
  memoryPct: number;
  diskPct: number;
}

/** Everything the rules look at, gathered from the rest of the app. */
export interface Observation {
  snapshot: Snapshot | null;
  containers: ContainersSnapshot | null;
  /** "disabled" when there's no database configured. */
  database: "disabled" | "connecting" | "ok" | "error";
}

/** Lets a rule ask the engine whether an alert is already pending or firing (needed for hysteresis). */
export type IsOn = (key: string) => boolean;

/** Gap between the firing and the resolving threshold. */
const HYSTERESIS = 5;
const MIN = 60_000;

/**
 * Threshold with hysteresis:
 *   - turns ON when the value goes above `limit`
 *   - only turns OFF again when it drops below `limit - HYSTERESIS`
 * So a temperature hovering right at 80 °C doesn't flip ON/OFF every 2 seconds.
 */
export function aboveWithHysteresis(value: number, limit: number, alreadyOn: boolean): boolean {
  return alreadyOn ? value > limit - HYSTERESIS : value > limit;
}

const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);
const fmt = (v: number) => v.toFixed(1);

export function evaluateRules(obs: Observation, t: Thresholds, isOn: IsOn, seenRunning: Set<string>): Evaluation[] {
  const out: Evaluation[] = [];
  const s = obs.snapshot;

  if (s) {
    const cpuTemp = pickCpuTemp(s.temperatures);
    if (cpuTemp !== null) {
      out.push({
        key: "cpu-temp",
        title: "CPU temperature high",
        severity: "critical",
        active: aboveWithHysteresis(cpuTemp, t.cpuTempC, isOn("cpu-temp")),
        detail: `CPU at ${fmt(cpuTemp)} °C (threshold ${t.cpuTempC} °C for 2 min)`,
        forMs: 2 * MIN,
      });
    }

    const nvmeTemp = pickNvmeTemp(s.temperatures);
    if (nvmeTemp !== null) {
      out.push({
        key: "nvme-temp",
        title: "NVMe temperature high",
        severity: "warning",
        active: aboveWithHysteresis(nvmeTemp, t.nvmeTempC, isOn("nvme-temp")),
        detail: `NVMe at ${fmt(nvmeTemp)} °C (threshold ${t.nvmeTempC} °C for 5 min)`,
        forMs: 5 * MIN,
      });
    }

    const memPct = pct(s.memory.usedBytes, s.memory.totalBytes);
    out.push({
      key: "memory",
      title: "Memory almost full",
      severity: "warning",
      active: aboveWithHysteresis(memPct, t.memoryPct, isOn("memory")),
      detail: `RAM at ${fmt(memPct)}% (threshold ${t.memoryPct}% for 5 min)`,
      forMs: 5 * MIN,
    });

    for (const d of s.disks) {
      const key = `disk:${d.name}`;
      const used = pct(d.usedBytes, d.totalBytes);
      out.push({
        key,
        title: `Disk "${d.name}" almost full`,
        severity: "warning",
        active: aboveWithHysteresis(used, t.diskPct, isOn(key)),
        detail: `${d.name} at ${fmt(used)}% (threshold ${t.diskPct}%)`,
        forMs: 1 * MIN,
      });
    }
  }

  // Containers: only judged when we actually have a fresh list from Docker.
  const c = obs.containers;
  if (c && c.status === "ok") {
    // Group by name: during a Coolify redeploy the old container (stopping) and the
    // new one (starting) briefly share a name. If ANY of them runs, the service is up.
    const byName = new Map<string, typeof c.containers>();
    for (const ct of c.containers) byName.set(ct.name, [...(byName.get(ct.name) ?? []), ct]);

    for (const [name, group] of byName) {
      const running = group.find((x) => x.state === "running");
      if (running) seenRunning.add(name);

      const unhealthyKey = `container-unhealthy:${name}`;
      out.push({
        key: unhealthyKey,
        title: `Container "${name}" is unhealthy`,
        severity: "critical",
        active: running?.health === "unhealthy",
        detail: running ? `${name}: ${running.status}` : `${name} is no longer running`,
        forMs: 1 * MIN,
      });

      // "Stopped" only counts for containers we saw running while this app was up,
      // otherwise old leftovers (like a Minecraft test server stopped days ago) would alert forever.
      const stoppedKey = `container-down:${name}`;
      if (seenRunning.has(name) || isOn(stoppedKey)) {
        const bad = group.find((x) => x.state === "restarting" || x.state === "dead" || exitedWithError(x.status));
        out.push({
          key: stoppedKey,
          title: `Container "${name}" is down`,
          severity: "critical",
          active: !running && bad !== undefined,
          detail: bad ? `${name}: ${bad.status}` : running ? `${name}: running again` : `${name}: ${group[0]?.status ?? "stopped"}`,
          forMs: 1 * MIN,
        });
      }
    }

    // Containers that disappeared completely (removed or replaced): resolve their alerts.
    for (const name of seenRunning) {
      if (byName.has(name)) continue;
      for (const prefix of ["container-unhealthy:", "container-down:"]) {
        const key = `${prefix}${name}`;
        if (isOn(key)) {
          out.push({ key, title: `Container "${name}"`, severity: "critical", active: false, detail: `${name} was removed`, forMs: 0 });
        }
      }
      seenRunning.delete(name);
    }
  }

  if (obs.database !== "disabled" && obs.database !== "connecting") {
    out.push({
      key: "database",
      title: "Database unreachable",
      severity: "critical",
      active: obs.database === "error",
      detail: obs.database === "error" ? "PostgreSQL isn't responding; history is not being recorded" : "PostgreSQL is back",
      forMs: 1 * MIN,
    });
  }

  if (obs.containers) {
    out.push({
      key: "docker",
      title: "Docker API unreachable",
      severity: "warning",
      active: obs.containers.status === "error",
      detail: obs.containers.error ?? "Docker API is back",
      forMs: 2 * MIN,
    });
  }

  return out;
}

/** "Exited (137) 3 minutes ago" -> true; "Exited (0) ..." -> false (a clean, intentional stop). */
export function exitedWithError(status: string): boolean {
  const m = status.match(/^Exited \((\d+)\)/);
  return m !== null && m[1] !== "0";
}
