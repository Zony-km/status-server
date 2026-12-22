import { statfs } from "node:fs/promises";
import type { DiskMetrics } from "../types.js";

/**
 * statfs() asks the kernel about the filesystem that contains a given path.
 * Mounting ONE empty folder from each disk into the container is enough to measure it:
 * there's no need (and it's not a good idea) to mount the whole disk.
 */
export async function readDisk(name: string, path: string): Promise<DiskMetrics | null> {
  try {
    const s = await statfs(path);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize; // space available to non-root users
    const used = (s.blocks - s.bfree) * s.bsize;
    return { name, path, totalBytes: total, usedBytes: used, freeBytes: free };
  } catch {
    // If the path doesn't exist (e.g. on a Mac), it's simply not reported.
    return null;
  }
}

export async function readDisks(disks: { name: string; path: string }[]): Promise<DiskMetrics[]> {
  const results = await Promise.all(disks.map((d) => readDisk(d.name, d.path)));
  return results.filter((d): d is DiskMetrics => d !== null);
}
