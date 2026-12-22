// Shared types for the metrics exposed by the API.

export interface CpuMetrics {
  /** Total CPU usage as a percentage (0-100). */
  usage: number;
  /** Usage per logical core, as a percentage. */
  cores: number[];
  /** System load average over 1, 5 and 15 minutes. */
  loadAvg: [number, number, number];
}

export interface MemoryMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
}

export interface DiskMetrics {
  name: string;
  path: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

export interface TempSensor {
  /** Chip name, e.g. "k10temp" (AMD CPU) or "nvme". */
  chip: string;
  /** Sensor label, e.g. "Tctl" or "Composite". */
  label: string;
  celsius: number;
}

export interface Snapshot {
  timestamp: string;
  hostname: string;
  uptimeSeconds: number;
  cpu: CpuMetrics;
  memory: MemoryMetrics;
  disks: DiskMetrics[];
  temperatures: TempSensor[];
}
