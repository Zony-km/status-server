import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TempSensor } from "../types.js";

async function readTrim(path: string): Promise<string | null> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return null;
  }
}

/**
 * Hardware sensors live in /sys/class/hwmon/hwmonN/:
 *   name          -> chip name ("k10temp" on Ryzen, "nvme" on the SSD)
 *   tempX_input   -> temperature in millidegrees (45125 = 45.125 °C)
 *   tempX_label   -> optional label ("Tctl", "Composite", ...)
 */
export async function readTemperatures(sysPath: string): Promise<TempSensor[]> {
  const base = join(sysPath, "class", "hwmon");
  let entries: string[];
  try {
    entries = await readdir(base);
  } catch {
    return []; // No /sys/class/hwmon (e.g. inside a VM)
  }

  const sensors: TempSensor[] = [];
  for (const entry of entries) {
    const dir = join(base, entry);
    const chip = (await readTrim(join(dir, "name"))) ?? entry;
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      const match = file.match(/^temp(\d+)_input$/);
      if (!match) continue;
      const raw = await readTrim(join(dir, file));
      if (raw === null) continue;
      const label = (await readTrim(join(dir, `temp${match[1]}_label`))) ?? `temp${match[1]}`;
      sensors.push({ chip, label, celsius: Math.round(Number(raw) / 100) / 10 });
    }
  }
  return sensors;
}
