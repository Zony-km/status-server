import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryMetrics } from "../types.js";

/**
 * /proc/meminfo has lines like:
 *   MemTotal:       16314824 kB
 *   MemAvailable:   14802012 kB
 * Returns a map of name -> bytes.
 */
export function parseMeminfo(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = line.match(/^(\w+(?:\(\w+\))?):\s+(\d+)(?:\s+kB)?/);
    if (!match) continue;
    const [, key, value] = match;
    const hasKb = line.trim().endsWith("kB");
    map.set(key!, Number(value) * (hasKb ? 1024 : 1));
  }
  return map;
}

/**
 * Careful: "used" RAM is NOT MemTotal - MemFree.
 * Linux uses free RAM as disk cache and gives it back when needed,
 * so the honest number is MemTotal - MemAvailable.
 */
export function toMemoryMetrics(info: Map<string, number>): MemoryMetrics {
  const total = info.get("MemTotal") ?? 0;
  const available = info.get("MemAvailable") ?? info.get("MemFree") ?? 0;
  const swapTotal = info.get("SwapTotal") ?? 0;
  const swapFree = info.get("SwapFree") ?? 0;
  return {
    totalBytes: total,
    usedBytes: total - available,
    availableBytes: available,
    swapTotalBytes: swapTotal,
    swapUsedBytes: swapTotal - swapFree,
  };
}

export async function readMemory(procPath: string): Promise<MemoryMetrics> {
  const text = await readFile(join(procPath, "meminfo"), "utf8");
  return toMemoryMetrics(parseMeminfo(text));
}
