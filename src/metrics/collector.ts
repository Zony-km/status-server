import { EventEmitter } from "node:events";
import { config } from "../config.js";
import type { Snapshot } from "../types.js";
import { computeUsage, readCpuTimes, readLoadAvg, type CpuTimes } from "./cpu.js";
import { readDisks } from "./disk.js";
import { readMemory } from "./memory.js";
import { readHostname, readUptime } from "./system.js";
import { readTemperatures } from "./temps.js";

/**
 * The collector takes a sample every `sampleIntervalMs` and keeps the latest one.
 * API requests read that sample instead of touching /proc every time:
 * this way 100 people watching the dashboard don't trigger 100 reads per second.
 *
 * It also emits a "sample" event after each one, so other parts of the app
 * (like the WebSocket hub) can react without the collector knowing they exist.
 */
export class Collector extends EventEmitter<{ sample: [Snapshot] }> {
  private prevCpu: CpuTimes[] | null = null;
  private latest: Snapshot | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastSampleAt = 0;

  async start(): Promise<void> {
    // First CPU read just to have something to compare against.
    this.prevCpu = await readCpuTimes(config.procPath);
    await new Promise((r) => setTimeout(r, 500));
    await this.sample();
    this.timer = setInterval(() => {
      this.sample().catch((err) => console.error("Failed to take sample:", err));
    }, config.sampleIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  getLatest(): Snapshot | null {
    return this.latest;
  }

  /** Milliseconds since the last successful sample (used by /health). */
  getSampleAgeMs(): number {
    return this.lastSampleAt ? Date.now() - this.lastSampleAt : Infinity;
  }

  private async sample(): Promise<void> {
    const [cpuTimes, loadAvg, memory, disks, temperatures, uptimeSeconds, hostname] = await Promise.all([
      readCpuTimes(config.procPath),
      readLoadAvg(config.procPath),
      readMemory(config.procPath),
      readDisks(config.disks),
      readTemperatures(config.sysPath),
      readUptime(config.procPath),
      readHostname(config.hostnameFile),
    ]);

    const prev = this.prevCpu ?? cpuTimes;
    const [totalNow, ...coresNow] = cpuTimes;
    const [totalPrev, ...coresPrev] = prev;

    this.latest = {
      timestamp: new Date().toISOString(),
      hostname,
      uptimeSeconds,
      cpu: {
        usage: totalNow && totalPrev ? computeUsage(totalPrev, totalNow) : 0,
        cores: coresNow.map((c, i) => (coresPrev[i] ? computeUsage(coresPrev[i], c) : 0)),
        loadAvg,
      },
      memory,
      disks,
      temperatures,
    };
    this.prevCpu = cpuTimes;
    this.lastSampleAt = Date.now();
    this.emit("sample", this.latest);
  }
}
