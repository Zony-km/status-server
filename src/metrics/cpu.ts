import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Accumulated times of a CPU (or core) since the system booted,
 * measured in "jiffies" (kernel clock ticks).
 */
export interface CpuTimes {
  idle: number;
  total: number;
}

/**
 * Parses the text of /proc/stat and returns the times of the whole CPU
 * (first element) and of each core.
 *
 * A line looks like this:
 *   cpu0 4705 356 584 3699 23 23 0 0 0 0
 *        user nice system idle iowait irq softirq steal guest guest_nice
 */
export function parseProcStat(text: string): CpuTimes[] {
  const result: CpuTimes[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("cpu")) continue;
    const parts = line.trim().split(/\s+/);
    const nums = parts.slice(1).map(Number);
    const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = nums;
    // guest and guest_nice are already included in user and nice, so they are not added.
    const idleAll = idle + iowait;
    const total = user + nice + system + idle + iowait + irq + softirq + steal;
    result.push({ idle: idleAll, total });
  }
  return result;
}

/**
 * CPU usage can't be read in one go: /proc/stat only has accumulated counters.
 * We take two samples and compare how much each counter grew.
 *
 *   usage = 1 - (idle_new - idle_old) / (total_new - total_old)
 */
export function computeUsage(prev: CpuTimes, curr: CpuTimes): number {
  const dTotal = curr.total - prev.total;
  const dIdle = curr.idle - prev.idle;
  if (dTotal <= 0) return 0;
  const usage = (1 - dIdle / dTotal) * 100;
  return Math.min(100, Math.max(0, Math.round(usage * 10) / 10));
}

export async function readCpuTimes(procPath: string): Promise<CpuTimes[]> {
  const text = await readFile(join(procPath, "stat"), "utf8");
  return parseProcStat(text);
}

/** /proc/loadavg: "0.52 0.58 0.59 1/467 12345" */
export function parseLoadAvg(text: string): [number, number, number] {
  const [a = "0", b = "0", c = "0"] = text.trim().split(/\s+/);
  return [Number(a), Number(b), Number(c)];
}

export async function readLoadAvg(procPath: string): Promise<[number, number, number]> {
  const text = await readFile(join(procPath, "loadavg"), "utf8");
  return parseLoadAvg(text);
}
