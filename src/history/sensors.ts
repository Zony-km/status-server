import type { TempSensor } from "../types.js";

/** Which sensors count as "the CPU" and "the NVMe" when saving history, in priority order. */
const CPU_SENSORS = [
  { chip: "k10temp", label: "Tctl" }, // AMD Ryzen
  { chip: "coretemp", label: "Package id 0" }, // Intel
];
const NVME_SENSORS = [{ chip: "nvme", label: "Composite" }];

function pick(sensors: TempSensor[], wanted: { chip: string; label: string }[]): number | null {
  for (const w of wanted) {
    const found = sensors.find((s) => s.chip === w.chip && s.label === w.label);
    if (found && Number.isFinite(found.celsius)) return found.celsius;
  }
  return null;
}

export function pickCpuTemp(sensors: TempSensor[]): number | null {
  return pick(sensors, CPU_SENSORS);
}

export function pickNvmeTemp(sensors: TempSensor[]): number | null {
  return pick(sensors, NVME_SENSORS);
}
