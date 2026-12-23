import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import type { WebSocket as WsSocket } from "ws";
import { LiveHub, type SampleSource } from "../src/live/hub.js";
import { parseClientMessage } from "../src/live/protocol.js";
import type { Snapshot } from "../src/types.js";

// ---------- Protocol ----------

test("parseClientMessage accepts a valid ping", () => {
  assert.deepEqual(parseClientMessage('{"type":"ping","t":123.5}'), { type: "ping", t: 123.5 });
});

test("parseClientMessage rejects garbage instead of throwing", () => {
  for (const raw of ["not json", "null", "42", '{"type":"ping"}', '{"type":"ping","t":"x"}', '{"type":"rm -rf"}']) {
    assert.equal(parseClientMessage(raw), null, raw);
  }
});

// ---------- Hub over a real WebSocket server ----------

function fakeSnapshot(cpu: number): Snapshot {
  return {
    timestamp: new Date().toISOString(),
    hostname: "test-host",
    uptimeSeconds: 1,
    cpu: { usage: cpu, cores: [cpu], loadAvg: [0, 0, 0] },
    memory: { totalBytes: 1, usedBytes: 0, availableBytes: 1, swapTotalBytes: 0, swapUsedBytes: 0 },
    disks: [],
    temperatures: [],
  };
}

class FakeSource extends EventEmitter implements SampleSource {
  latest: Snapshot | null = fakeSnapshot(1);
  getLatest() {
    return this.latest;
  }
}

/** Opens a client and queues every message, so tests can `await next()` in order. */
function connect(url: string) {
  const ws = new WebSocket(url);
  const queue: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  const next = (timeoutMs = 2000) =>
    new Promise<any>((resolve, reject) => {
      if (queue.length) return resolve(queue.shift());
      const timer = setTimeout(() => reject(new Error("timed out waiting for a message")), timeoutMs);
      waiters.push((m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("connection failed")));
  });
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code)));
  return { ws, next, opened, closed };
}

let app: FastifyInstance;
let source: FakeSource;
let hub: LiveHub;
let url: string;

before(async () => {
  source = new FakeSource();
  hub = new LiveHub(source, { heartbeatMs: 60_000, maxBufferedBytes: 1024 * 1024 });
  hub.start();
  app = Fastify();
  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 } });
  app.get("/ws", { websocket: true }, (socket) => hub.add(socket));
  await app.listen({ port: 0, host: "127.0.0.1" });
  url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws`;
});

after(async () => {
  hub.stop();
  await app.close();
});

test("a new client immediately gets the latest sample", async () => {
  const c = connect(url);
  await c.opened;
  const first = await c.next();
  assert.equal(first.type, "sample");
  assert.equal(first.data.cpu.usage, 1);
  assert.equal(first.viewers, 1);
  c.ws.close();
  await c.closed;
});

test("new samples are pushed to every connected client", async () => {
  const a = connect(url);
  await a.opened;
  await a.next(); // initial sample
  const b = connect(url);
  await b.opened;
  await b.next(); // b's initial sample
  assert.deepEqual(await a.next(), { type: "viewers", count: 2 }); // a hears that b joined

  source.emit("sample", fakeSnapshot(42));
  const [ma, mb] = await Promise.all([a.next(), b.next()]);
  assert.equal(ma.data.cpu.usage, 42);
  assert.equal(mb.data.cpu.usage, 42);
  assert.equal(ma.viewers, 2);

  b.ws.close();
  await b.closed;
  assert.deepEqual(await a.next(), { type: "viewers", count: 1 }); // a hears that b left
  a.ws.close();
  await a.closed;
});

test("the server answers pings so the browser can measure latency", async () => {
  const c = connect(url);
  await c.opened;
  await c.next();
  c.ws.send(JSON.stringify({ type: "ping", t: 777 }));
  assert.deepEqual(await c.next(), { type: "pong", t: 777 });
  c.ws.close();
  await c.closed;
});

test("oversized messages close the connection (1009: message too big)", async () => {
  const c = connect(url);
  await c.opened;
  await c.next();
  c.ws.send("x".repeat(5000));
  assert.equal(await c.closed, 1009);
});

// ---------- Heartbeat with a fake socket ----------

test("the heartbeat terminates clients that stop answering pings", () => {
  const h = new LiveHub(new FakeSource(), { heartbeatMs: 60_000, maxBufferedBytes: 1024 });
  const calls: string[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    send: () => {},
    ping: () => calls.push("ping"),
    terminate: () => calls.push("terminate"),
    close: () => {},
  }) as unknown as WsSocket;

  h.add(socket);
  assert.equal(h.viewers, 1);
  h.checkAlive(); // 1st round: marked as "waiting for pong", gets pinged
  assert.deepEqual(calls, ["ping"]);
  h.checkAlive(); // 2nd round: never answered -> terminated
  assert.deepEqual(calls, ["ping", "terminate"]);
  assert.equal(h.viewers, 0);
});

test("a client that answers with pong stays connected", () => {
  const h = new LiveHub(new FakeSource(), { heartbeatMs: 60_000, maxBufferedBytes: 1024 });
  const calls: string[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    send: () => {},
    ping: () => {
      calls.push("ping");
      queueMicrotask(() => socket.emit("pong"));
    },
    terminate: () => calls.push("terminate"),
    close: () => {},
  });
  h.add(socket as unknown as WsSocket);
  h.checkAlive();
  socket.emit("pong");
  h.checkAlive();
  assert.ok(!calls.includes("terminate"));
  assert.equal(h.viewers, 1);
});

// ---------- Containers channel ----------

test("container snapshots are sent on connect and broadcast when they change", async () => {
  const samples = new FakeSource();
  const containers = Object.assign(new EventEmitter(), {
    latest: { status: "ok", timestamp: "t0", containers: [] } as any,
    getLatest() {
      return this.latest;
    },
  });
  const h = new LiveHub(samples, { heartbeatMs: 60_000, maxBufferedBytes: 1024 * 1024 }, containers as any);
  h.start();
  const a2 = Fastify();
  await a2.register(fastifyWebsocket);
  a2.get("/ws", { websocket: true }, (socket) => h.add(socket));
  await a2.listen({ port: 0, host: "127.0.0.1" });
  const c = connect(`ws://127.0.0.1:${(a2.server.address() as AddressInfo).port}/ws`);
  await c.opened;
  assert.equal((await c.next()).type, "sample");
  const initial = await c.next();
  assert.equal(initial.type, "containers");
  assert.equal(initial.data.timestamp, "t0");

  containers.emit("containers", { status: "ok", timestamp: "t1", containers: [] });
  const update = await c.next();
  assert.equal(update.type, "containers");
  assert.equal(update.data.timestamp, "t1");

  c.ws.close();
  await c.closed;
  h.stop();
  await a2.close();
});
