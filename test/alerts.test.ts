import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { AlertEngine, describeDowntime, formatDuration } from "../src/alerts/engine.js";
import { buildDiscordPayload, DiscordNotifier, isDiscordWebhookUrl, type Notifier } from "../src/alerts/notifier.js";
import { aboveWithHysteresis, exitedWithError, type Observation } from "../src/alerts/rules.js";
import { MemoryAlertStore } from "../src/alerts/store.js";
import type { AlertEvent } from "../src/alerts/types.js";
import type { ContainerInfo } from "../src/docker/types.js";
import type { Snapshot } from "../src/types.js";

const log = Fastify({ logger: false }).log;
const MIN = 60_000;

// ---------- Helpers: a fake clock, a fake notifier and data builders ----------

class FakeNotifier implements Notifier {
  sent: AlertEvent[] = [];
  send(e: AlertEvent) {
    this.sent.push(e);
  }
  async flush() {}
  status() {
    return { status: "ok" as const };
  }
  kinds() {
    return this.sent.map((e) => `${e.kind}:${e.key}`);
  }
}

function setup(start = Date.parse("2026-12-24T12:00:00Z")) {
  let now = start;
  const notifier = new FakeNotifier();
  const engine = new AlertEngine(notifier, {
    thresholds: { cpuTempC: 80, nvmeTempC: 65, memoryPct: 90, diskPct: 85 },
    reminderMs: 6 * 60 * MIN,
    now: () => now,
    log,
  });
  const advance = (ms: number) => (now += ms);
  return { engine, notifier, advance };
}

function snapshot(opts: { cpuTemp?: number | null; memPct?: number; diskPct?: number } = {}): Snapshot {
  const { cpuTemp = 40, memPct = 10, diskPct = 10 } = opts;
  return {
    timestamp: new Date().toISOString(),
    hostname: "zony-server",
    uptimeSeconds: 1000,
    cpu: { usage: 1, cores: [1], loadAvg: [0, 0, 0] },
    memory: { totalBytes: 100, usedBytes: memPct, availableBytes: 100 - memPct, swapTotalBytes: 0, swapUsedBytes: 0 },
    disks: [{ name: "Data", path: "/x", totalBytes: 100, usedBytes: diskPct, freeBytes: 100 - diskPct }],
    temperatures: cpuTemp === null ? [] : [{ chip: "k10temp", label: "Tctl", celsius: cpuTemp }],
  };
}

const obs = (s: Snapshot | null, containers: ContainerInfo[] | null = null, database: Observation["database"] = "ok"): Observation => ({
  snapshot: s,
  containers: containers ? { status: "ok", timestamp: "", containers } : null,
  database,
});

const ct = (name: string, state: string, status: string, health: ContainerInfo["health"] = "none"): ContainerInfo => ({
  id: name, name, image: "img", state, health, status, cpuPercent: null, memUsedBytes: null, memLimitBytes: null,
});

/** Feeds the same observation every 2 s for `ms` milliseconds, like the real collector. */
function run(engine: AlertEngine, advance: (ms: number) => void, o: Observation, ms: number) {
  for (let t = 0; t < ms; t += 2000) {
    engine.evaluate(o);
    advance(2000);
  }
  engine.evaluate(o);
}

// ---------- Small pure functions ----------

test("hysteresis: turns on above the limit, only turns off 5 below it", () => {
  assert.equal(aboveWithHysteresis(80.5, 80, false), true);
  assert.equal(aboveWithHysteresis(79, 80, false), false);
  assert.equal(aboveWithHysteresis(78, 80, true), true); // already on: 78 > 75, stays on
  assert.equal(aboveWithHysteresis(74.9, 80, true), false);
});

test("exitedWithError distinguishes crashes from clean stops", () => {
  assert.equal(exitedWithError("Exited (137) 2 minutes ago"), true);
  assert.equal(exitedWithError("Exited (0) 2 minutes ago"), false);
  assert.equal(exitedWithError("Up 3 hours"), false);
});

test("formatDuration", () => {
  assert.equal(formatDuration(20_000), "less than a minute");
  assert.equal(formatDuration(6 * MIN), "6 min");
  assert.equal(formatDuration(62 * MIN), "1 h 2 min");
  assert.equal(formatDuration((24 * 60 + 5) * MIN), "1 d 5 min");
});

// ---------- The state machine ----------

test("a short spike never notifies (PENDING -> OK silently)", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot({ cpuTemp: 90 })), 30_000);
  run(engine, advance, obs(snapshot({ cpuTemp: 50 })), 10_000);
  assert.deepEqual(notifier.sent, []);
});

test("CPU temperature: fires after 2 min, notifies once, resolves with hysteresis", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot({ cpuTemp: 85 })), 1.5 * MIN);
  assert.deepEqual(notifier.kinds(), []); // still PENDING

  run(engine, advance, obs(snapshot({ cpuTemp: 85 })), 1 * MIN);
  assert.deepEqual(notifier.kinds(), ["firing:cpu-temp"]);
  assert.equal(engine.snapshot().active.length, 1);

  run(engine, advance, obs(snapshot({ cpuTemp: 78 })), 5 * MIN); // below 80 but above 75
  assert.deepEqual(notifier.kinds(), ["firing:cpu-temp"]); // no flapping

  run(engine, advance, obs(snapshot({ cpuTemp: 70 })), 2000);
  assert.deepEqual(notifier.kinds(), ["firing:cpu-temp", "resolved:cpu-temp"]);
  // Fired at minute 2, resolved at minute 7.5: 5.5 min, shown rounded as "6 min"
  assert.match(notifier.sent[1]!.detail, /was firing for 6 min/);
  assert.equal(engine.snapshot().active.length, 0);
});

test("a long-running alert sends one reminder every 6 hours", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot({ diskPct: 90 })), 7 * 60 * MIN);
  assert.deepEqual(notifier.kinds(), ["firing:disk:Data", "reminder:disk:Data"]);
});

test("missing data never resolves an alert ('no data' is not 'all good')", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot({ cpuTemp: 90 })), 3 * MIN);
  run(engine, advance, obs(snapshot({ cpuTemp: null })), 5 * MIN); // sensor disappeared
  run(engine, advance, obs(null), 1 * MIN); // no snapshot at all
  assert.deepEqual(notifier.kinds(), ["firing:cpu-temp"]);
});

test("unhealthy container fires after 1 min and resolves when healthy again", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot(), [ct("postgres", "running", "Up 1 hour (unhealthy)", "unhealthy")]), 70_000);
  run(engine, advance, obs(snapshot(), [ct("postgres", "running", "Up 1 hour (healthy)", "healthy")]), 2000);
  assert.deepEqual(notifier.kinds(), ["firing:container-unhealthy:postgres", "resolved:container-unhealthy:postgres"]);
});

test("a container that crashes alerts; one that was already stopped doesn't", () => {
  const { engine, notifier, advance } = setup();
  const mc = ct("mc", "exited", "Exited (137) 5 days ago"); // leftover from long ago
  run(engine, advance, obs(snapshot(), [mc, ct("app", "running", "Up 2 hours")]), 10_000);
  run(engine, advance, obs(snapshot(), [mc, ct("app", "exited", "Exited (1) 3 seconds ago")]), 70_000);
  assert.deepEqual(notifier.kinds(), ["firing:container-down:app"]);
});

test("a Coolify redeploy (old container stopping, new one running, same name) doesn't alert", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot(), [ct("zony-status", "running", "Up 1 hour")]), 10_000);
  run(engine, advance, obs(snapshot(), [ct("zony-status", "exited", "Exited (137) 1 second ago"), ct("zony-status", "running", "Up 2 seconds")]), 90_000);
  run(engine, advance, obs(snapshot(), [ct("zony-status", "running", "Up 2 minutes")]), 10_000);
  assert.deepEqual(notifier.sent, []);
});

test("removing a crashed container resolves its alert", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot(), [ct("app", "running", "Up 2 hours")]), 2000);
  run(engine, advance, obs(snapshot(), [ct("app", "exited", "Exited (1) now")]), 70_000);
  run(engine, advance, obs(snapshot(), []), 2000); // docker rm app
  assert.deepEqual(notifier.kinds(), ["firing:container-down:app", "resolved:container-down:app"]);
  assert.match(notifier.sent[1]!.detail, /was removed/);
});

test("database errors alert after 1 min", () => {
  const { engine, notifier, advance } = setup();
  run(engine, advance, obs(snapshot(), null, "error"), 70_000);
  run(engine, advance, obs(snapshot(), null, "ok"), 2000);
  assert.deepEqual(notifier.kinds(), ["firing:database", "resolved:database"]);
});

test("alerts restored after a restart don't notify again, but still resolve", async () => {
  const store = new MemoryAlertStore();
  await store.saveFiring({
    key: "cpu-temp", title: "CPU temperature high", severity: "critical", detail: "CPU at 85 °C",
    firedAt: "2026-12-24T11:00:00.000Z", lastNotifiedAt: "2026-12-24T11:00:00.000Z",
  });
  const { engine, notifier, advance } = setup();
  await engine.attachStore(store);
  assert.equal(engine.snapshot().active.length, 1);
  run(engine, advance, obs(snapshot({ cpuTemp: 85 })), 10_000);
  assert.deepEqual(notifier.sent, []); // no duplicate "firing"
  run(engine, advance, obs(snapshot({ cpuTemp: 50 })), 2000);
  assert.deepEqual(notifier.kinds(), ["resolved:cpu-temp"]);
  await engine.idle();
  assert.deepEqual(await store.loadFiring(), []);
});

test("describeDowntime tells a host reboot from an app restart, and ignores redeploys", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  assert.equal(describeDowntime(now - 40_000, now, 99_999, "zony-server"), null); // 40 s: a redeploy
  const reboot = describeDowntime(now - 30 * MIN, now, 120, "zony-server")!;
  assert.equal(reboot.title, "Server back online");
  assert.match(reboot.detail, /no data for 30 min.*restarted 2 min ago/);
  const appOnly = describeDowntime(now - 10 * MIN, now, 5 * 24 * 3600, "zony-server")!;
  assert.equal(appOnly.title, "Monitoring back online");
});

// ---------- Discord payloads and the HTTP client ----------

test("isDiscordWebhookUrl only accepts real webhook URLs", () => {
  assert.ok(isDiscordWebhookUrl("https://discord.com/api/webhooks/123456/abc-DEF_9"));
  assert.ok(isDiscordWebhookUrl("https://discordapp.com/api/webhooks/1/x"));
  assert.ok(!isDiscordWebhookUrl("http://discord.com/api/webhooks/1/x")); // no TLS
  assert.ok(!isDiscordWebhookUrl("https://discord.com.evil.example/api/webhooks/1/x"));
  assert.ok(!isDiscordWebhookUrl("https://example.com/hook"));
});

test("Discord payload: title prefix, colors, and mentions disabled", () => {
  const p = buildDiscordPayload(
    { key: "k", title: "CPU temperature high", severity: "critical", kind: "firing", detail: "CPU at 85 °C", createdAt: "2026-12-24T12:00:00.000Z" },
    "zony-server",
  );
  assert.equal(p.embeds[0]!.title, "🔴 FIRING · CPU temperature high");
  assert.equal(p.embeds[0]!.color, 0xf2555a);
  assert.equal(p.embeds[0]!.footer.text, "zony-server");
  assert.deepEqual(p.allowed_mentions, { parse: [] });
  const resolved = buildDiscordPayload({ key: "k", title: "T", severity: "warning", kind: "resolved", detail: "", createdAt: "" }, "h");
  assert.equal(resolved.embeds[0]!.title, "🟢 RESOLVED · T");
});

let server: Server;
let base: string;
const received: { path: string; body: any }[] = [];
let script: number[] = []; // status codes to answer, in order (then 204)

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      received.push({ path: req.url ?? "", body: raw ? JSON.parse(raw) : null });
      const code = script.shift() ?? 204;
      res.statusCode = code;
      if (code === 429) {
        res.setHeader("Content-Type", "application/json");
        return res.end(JSON.stringify({ message: "You are being rate limited.", retry_after: 0.05, global: false }));
      }
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

const event = (title: string): AlertEvent => ({ key: title, title, severity: "warning", kind: "firing", detail: "d", createdAt: new Date().toISOString() });
const fastOpts = { validateUrl: false, minGapMs: 1, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 20))) };

test("DiscordNotifier sends events in order and survives 429 and 500 responses", async () => {
  received.length = 0;
  script = [429, 500];
  const n = new DiscordNotifier(`${base}/hook-a`, () => "zony-server", log, fastOpts);
  n.send(event("first"));
  n.send(event("second"));
  await n.flush(5000);
  // first: 429 -> 500 -> 204, then second: 204
  assert.equal(received.length, 4);
  assert.deepEqual(received.map((r) => r.body.embeds[0].title.split(" · ")[1]), ["first", "first", "first", "second"]);
  assert.deepEqual(n.status(), { status: "ok" });
});

test("DiscordNotifier stops using a deleted webhook (404) and reports it", async () => {
  received.length = 0;
  script = [404];
  const n = new DiscordNotifier(`${base}/hook-b`, () => "zony-server", log, fastOpts);
  n.send(event("one"));
  await n.flush(5000);
  n.send(event("two")); // must not even be attempted
  await n.flush(5000);
  assert.equal(received.length, 1);
  assert.equal(n.status().status, "error");
  assert.match(n.status().error!, /HTTP 404/);
});

test("DiscordNotifier refuses a URL that isn't a Discord webhook", () => {
  const n = new DiscordNotifier("https://example.com/not-discord", () => "h", log);
  assert.equal(n.status().status, "error");
});
