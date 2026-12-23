import { EventEmitter } from "node:events";
import type { DockerClient } from "./client.js";
import { cleanName, cpuPercent, cpuReading, healthOf, memoryUsed, shortImage, sortContainers, type CpuReading } from "./parse.js";
import type { ContainerInfo, ContainersSnapshot } from "./types.js";

/**
 * Polls Docker every `intervalMs`, computes CPU/memory per container and emits a
 * "containers" event, exactly like the Collector does with "sample".
 */
export class DockerMonitor extends EventEmitter<{ containers: [ContainersSnapshot] }> {
  private latest: ContainersSnapshot | null = null;
  private prevCpu = new Map<string, CpuReading>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly client: DockerClient,
    private readonly intervalMs: number,
  ) {
    super();
  }

  start(): void {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  getLatest(): ContainersSnapshot | null {
    return this.latest;
  }

  async poll(): Promise<void> {
    if (this.running) return; // a slow Docker must never pile up overlapping polls
    this.running = true;
    try {
      const list = await this.client.listContainers();

      // Stats only for running containers, all in parallel. allSettled: one failing
      // container (e.g. it stopped a millisecond ago) doesn't break the whole list.
      const running = list.filter((c) => c.State === "running");
      const results = await Promise.allSettled(running.map((c) => this.client.stats(c.Id)));
      const statsById = new Map(running.map((c, i) => [c.Id, results[i]]));

      const seen = new Set<string>();
      const containers: ContainerInfo[] = list.map((c) => {
        seen.add(c.Id);
        const result = statsById.get(c.Id);
        const stats = result?.status === "fulfilled" ? result.value : null;

        let cpu: number | null = null;
        const reading = stats ? cpuReading(stats) : null;
        if (reading) {
          const prev = this.prevCpu.get(c.Id);
          if (prev) cpu = cpuPercent(prev, reading);
          this.prevCpu.set(c.Id, reading);
        }

        return {
          id: c.Id.slice(0, 12),
          name: cleanName(c),
          image: shortImage(c.Image),
          state: c.State,
          health: healthOf(c),
          status: c.Status,
          cpuPercent: cpu,
          memUsedBytes: stats ? memoryUsed(stats) : null,
          memLimitBytes: stats?.memory_stats.limit ?? null,
        };
      });

      // Forget containers that no longer exist (e.g. replaced by a redeploy).
      for (const id of this.prevCpu.keys()) if (!seen.has(id)) this.prevCpu.delete(id);

      this.publish({ status: "ok", timestamp: new Date().toISOString(), containers: sortContainers(containers) });
    } catch (err) {
      this.publish({
        status: "error",
        error: (err as Error).message,
        timestamp: new Date().toISOString(),
        containers: this.latest?.containers ?? [],
      });
    } finally {
      this.running = false;
    }
  }

  private publish(snapshot: ContainersSnapshot): void {
    this.latest = snapshot;
    this.emit("containers", snapshot);
  }
}
