import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMeminfo, toMemoryMetrics } from "../src/metrics/memory.js";
import { parseDisks } from "../src/config.js";
import { parseUptime } from "../src/metrics/system.js";

const meminfo = `MemTotal:       16000000 kB
MemFree:         2000000 kB
MemAvailable:   12000000 kB
Buffers:          100000 kB
Cached:          9000000 kB
SwapTotal:       4000000 kB
SwapFree:        3000000 kB
HugePages_Total:       0`;

test("used RAM is computed from MemAvailable, not MemFree", () => {
  const m = toMemoryMetrics(parseMeminfo(meminfo));
  assert.equal(m.totalBytes, 16000000 * 1024);
  assert.equal(m.usedBytes, 4000000 * 1024);
  assert.equal(m.swapUsedBytes, 1000000 * 1024);
});

test("parseMeminfo doesn't multiply values without kB", () => {
  assert.equal(parseMeminfo(meminfo).get("HugePages_Total"), 0);
});

test("parseDisks understands comma-separated 'Name:/path' entries", () => {
  assert.deepEqual(parseDisks("System:/host/disks/system, Data:/host/disks/data"), [
    { name: "System", path: "/host/disks/system" },
    { name: "Data", path: "/host/disks/data" },
  ]);
});

test("parseUptime returns whole seconds", () => {
  assert.equal(parseUptime("35296.53 70223.41\n"), 35296);
});
