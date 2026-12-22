import { test } from "node:test";
import assert from "node:assert/strict";
import { computeUsage, parseLoadAvg, parseProcStat } from "../src/metrics/cpu.js";

const statA = `cpu  100 0 100 800 0 0 0 0 0 0
cpu0 50 0 50 400 0 0 0 0 0 0
cpu1 50 0 50 400 0 0 0 0 0 0
intr 12345
ctxt 6789`;

const statB = `cpu  200 0 200 1000 0 0 0 0 0 0
cpu0 150 0 50 400 0 0 0 0 0 0
cpu1 50 0 150 600 0 0 0 0 0 0
intr 12999`;

test("parseProcStat reads the total and each core, ignoring other lines", () => {
  const times = parseProcStat(statA);
  assert.equal(times.length, 3);
  assert.deepEqual(times[0], { idle: 800, total: 1000 });
});

test("computeUsage computes the percentage between two samples", () => {
  const [totalA, core0A, core1A] = parseProcStat(statA);
  const [totalB, core0B, core1B] = parseProcStat(statB);
  // Total: grew by 400, idle grew by 200 -> 50% usage
  assert.equal(computeUsage(totalA!, totalB!), 50);
  // Core 0: grew by 100 and none of it was idle -> 100%
  assert.equal(computeUsage(core0A!, core0B!), 100);
  // Core 1: grew by 300, 200 of it idle -> 33.3%
  assert.equal(computeUsage(core1A!, core1B!), 33.3);
});

test("computeUsage doesn't divide by zero when no time has passed", () => {
  const [t] = parseProcStat(statA);
  assert.equal(computeUsage(t!, t!), 0);
});

test("parseLoadAvg reads the three averages", () => {
  assert.deepEqual(parseLoadAvg("0.52 0.58 0.59 1/467 12345\n"), [0.52, 0.58, 0.59]);
});
