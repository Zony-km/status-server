import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DockerClient } from "../src/docker/client.js";
import { DockerMonitor } from "../src/docker/monitor.js";
import {
  cleanName,
  cpuPercent,
  cpuReading,
  healthOf,
  memoryUsed,
  shortImage,
  sortContainers,
} from "../src/docker/parse.js";
import type { ContainerInfo, DockerContainer, DockerStats } from "../src/docker/types.js";

// ---------- Pure functions (fixtures shaped like real Docker 29 responses) ----------

test("cleanName strips Coolify's resource ID and deploy timestamp", () => {
  assert.equal(cleanName({ Names: ["/zony-status-vde9gntjckor7sorjkgbtra-20261222T084658"] }), "zony-status");
  assert.equal(cleanName({ Names: ["/postgres-vde9gntjckor7sorjkgbtra-20261222T084658"] }), "postgres");
  assert.equal(cleanName({ Names: ["/coolify-proxy"] }), "coolify-proxy");
  assert.equal(cleanName({ Names: ["/mc"] }), "mc");
});

test("shortImage drops the registry and digest", () => {
  assert.equal(shortImage("ghcr.io/coollabsio/coolify:4.7.13"), "coollabsio/coolify:4.7.13");
  assert.equal(shortImage("postgres:18-alpine@sha256:abc123"), "postgres:18-alpine");
  assert.equal(shortImage("localhost:5000/app:1"), "app:1");
  assert.equal(shortImage("traefik:v3.6"), "traefik:v3.6");
});

test("shortImage cleans up images built by Coolify", () => {
  assert.equal(
    shortImage("vde9gntjckor7sorjkgbtra_zony-status:8857aa7a8d891375afe3e0a77af17a38094b5422"),
    "zony-status:8857aa7",
  );
});

test("healthOf prefers Docker 29's Health field", () => {
  assert.equal(healthOf({ State: "running", Health: { Status: "healthy" }, Status: "Up 6 seconds (healthy)" }), "healthy");
  assert.equal(healthOf({ State: "running", Health: { Status: "unhealthy" }, Status: "Up 21 seconds (unhealthy)" }), "unhealthy");
  assert.equal(healthOf({ State: "running", Health: { Status: "none" }, Status: "Up 22 seconds" }), "none");
});

test("healthOf ignores the stale health of stopped containers", () => {
  // Real case: itzg/minecraft-server killed 5 days ago still reports its last "unhealthy" check
  assert.equal(healthOf({ State: "exited", Health: { Status: "unhealthy" }, Status: "Exited (137) 5 days ago" }), "none");
});

test("healthOf falls back to the Status text on older Docker versions", () => {
  assert.equal(healthOf({ State: "running", Status: "Up 2 hours (healthy)" }), "healthy");
  assert.equal(healthOf({ State: "running", Status: "Up 2 hours (unhealthy)" }), "unhealthy");
  assert.equal(healthOf({ State: "running", Status: "Up 3 seconds (health: starting)" }), "starting");
  assert.equal(healthOf({ State: "exited", Status: "Exited (137) 3 days ago" }), "none");
});

const stats = (container: number, system: number, cpus = 12): DockerStats => ({
  cpu_stats: { cpu_usage: { total_usage: container }, system_cpu_usage: system, online_cpus: cpus },
  memory_stats: { usage: 100 * 1024 * 1024, limit: 16e9, stats: { inactive_file: 30 * 1024 * 1024 } },
});

test("cpuPercent uses the docker stats formula (100% = one full core)", () => {
  // The machine spent 12 s of CPU time (1 s × 12 cores); the container used 0.5 s of it:
  // half of one core = 50%
  const prev = cpuReading(stats(0, 0 + 1))!;
  const curr = cpuReading(stats(0.5e9, 12e9 + 1))!;
  assert.equal(cpuPercent(prev, curr), 50);
});

test("cpuPercent returns null instead of nonsense when counters didn't move or reset", () => {
  const a = cpuReading(stats(5e9, 10e9))!;
  assert.equal(cpuPercent(a, a), null);
  assert.equal(cpuPercent(a, cpuReading(stats(1e9, 20e9))!), null); // container restarted, counter reset
});

test("cpuReading is null for stopped containers (Docker reports zeros)", () => {
  assert.equal(
    cpuReading({ cpu_stats: { cpu_usage: { total_usage: 0 } }, memory_stats: {} }),
    null,
  );
});

test("memoryUsed subtracts reclaimable page cache, like docker stats", () => {
  assert.equal(memoryUsed(stats(0, 0)), 70 * 1024 * 1024);
  // cgroup v1 name for the same thing
  assert.equal(memoryUsed({ ...stats(0, 0), memory_stats: { usage: 1000, stats: { total_inactive_file: 400 } } }), 600);
  assert.equal(memoryUsed({ ...stats(0, 0), memory_stats: {} }), null);
});

test("sortContainers puts problems first", () => {
  const c = (name: string, state: string, health: ContainerInfo["health"]): ContainerInfo => ({
    id: name, name, image: "", state, health, status: "", cpuPercent: null, memUsedBytes: null, memLimitBytes: null,
  });
  const sorted = sortContainers([
    c("zeta", "running", "healthy"),
    c("mc", "exited", "none"),
    c("alpha", "running", "none"),
    c("broken", "running", "unhealthy"),
    c("loop", "restarting", "none"),
  ]).map((x) => x.name);
  assert.deepEqual(sorted, ["broken", "loop", "alpha", "zeta", "mc"]);
});

// ---------- DockerMonitor against a fake Docker API ----------

const ID_A = "a".repeat(64);
const ID_B = "b".repeat(64);
const list: DockerContainer[] = [
  { Id: ID_A, Names: ["/zony-status-vde9gntjckor7sorjkgbtra-20261222T084658"], Image: "zony-status:latest", State: "running", Status: "Up 1 hour (healthy)", Health: { Status: "healthy" } },
  { Id: ID_B, Names: ["/mc"], Image: "itzg/minecraft-server:java21", State: "exited", Status: "Exited (137) 3 days ago", Health: { Status: "unhealthy" } },
];

let server: Server;
let baseUrl: string;
const requests: string[] = [];
let tick = 0;

before(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/containers/json?all=true") return res.end(JSON.stringify(list));
    if (req.url === `/containers/${ID_A}/stats?stream=false&one-shot=true`) {
      tick++;
      // Each poll: machine advances 12e9 ns (1 s × 12 cores), container 1.2e9 ns -> 120% (1.2 cores)
      return res.end(JSON.stringify(stats(tick * 1.2e9, tick * 12e9)));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

test("DockerMonitor computes CPU between polls and only asks for stats of running containers", async () => {
  const monitor = new DockerMonitor(new DockerClient(baseUrl), 60_000);
  const events: unknown[] = [];
  monitor.on("containers", (s) => events.push(s));

  await monitor.poll();
  let snap = monitor.getLatest()!;
  assert.equal(snap.status, "ok");
  const first = snap.containers.find((c) => c.name === "zony-status")!;
  assert.equal(first.cpuPercent, null); // no previous reading yet
  assert.equal(first.memUsedBytes, 70 * 1024 * 1024);
  assert.equal(first.health, "healthy");
  assert.equal(first.id, "a".repeat(12));

  await monitor.poll();
  snap = monitor.getLatest()!;
  assert.equal(snap.containers.find((c) => c.name === "zony-status")!.cpuPercent, 120);
  const mc = snap.containers.find((c) => c.name === "mc")!;
  assert.equal(mc.cpuPercent, null);
  assert.equal(mc.state, "exited");
  assert.equal(mc.health, "none"); // its stale "unhealthy" is ignored
  assert.equal(snap.containers.at(-1)!.name, "mc"); // stopped containers sort last

  assert.equal(events.length, 2);
  // Every request was a GET, and the exited container never got a stats call
  assert.ok(requests.every((r) => r.startsWith("GET ")));
  assert.ok(!requests.some((r) => r.includes(ID_B)));
});

test("DockerMonitor reports an error (and keeps the last list) when Docker is unreachable", async () => {
  const monitor = new DockerMonitor(new DockerClient("http://127.0.0.1:1", 500), 60_000);
  await monitor.poll();
  const snap = monitor.getLatest()!;
  assert.equal(snap.status, "error");
  assert.ok(snap.error);
  assert.deepEqual(snap.containers, []);
});
