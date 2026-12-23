import { test } from "node:test";
import assert from "node:assert/strict";
import { sortMigrations } from "../src/db/migrate.js";
import { RANGES } from "../src/history/query.js";
import { pickCpuTemp, pickNvmeTemp } from "../src/history/sensors.js";

const sensors = [
  { chip: "nvme", label: "Composite", celsius: 26.9 },
  { chip: "nvme", label: "Sensor 1", celsius: 44.9 },
  { chip: "k10temp", label: "Tctl", celsius: 34.1 },
  { chip: "k10temp", label: "Tccd1", celsius: 42.3 },
];

test("pickCpuTemp uses Tctl on Ryzen", () => {
  assert.equal(pickCpuTemp(sensors), 34.1);
});

test("pickCpuTemp falls back to the Intel package sensor", () => {
  assert.equal(pickCpuTemp([{ chip: "coretemp", label: "Package id 0", celsius: 51 }]), 51);
});

test("pickNvmeTemp uses the Composite sensor, not the internal ones", () => {
  assert.equal(pickNvmeTemp(sensors), 26.9);
});

test("temperature pickers return null when there are no sensors", () => {
  assert.equal(pickCpuTemp([]), null);
  assert.equal(pickNvmeTemp([]), null);
});

test("sortMigrations keeps only numbered .sql files, in order", () => {
  assert.deepEqual(sortMigrations(["002_b.sql", "README.md", "001_a.sql", "notes.sql", "010_c.sql"]), [
    "001_a.sql",
    "002_b.sql",
    "010_c.sql",
  ]);
});

test("every range produces a chart-friendly number of points", () => {
  for (const [key, { seconds, bucketSeconds }] of Object.entries(RANGES)) {
    const points = seconds / bucketSeconds;
    assert.ok(points >= 100 && points <= 400, `${key} would have ${points} points`);
    assert.ok(Number.isInteger(points), `${key} buckets don't divide the range evenly`);
  }
});
