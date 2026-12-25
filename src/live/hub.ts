import type { WebSocket } from "ws";
import type { AlertsSnapshot } from "../alerts/types.js";
import type { ContainersSnapshot } from "../docker/types.js";
import type { Snapshot } from "../types.js";
import { parseClientMessage, type ServerMessage } from "./protocol.js";

/** Anything that produces samples: the real Collector, or a fake one in tests. */
export interface SampleSource {
  getLatest(): Snapshot | null;
  on(event: "sample", listener: (s: Snapshot) => void): unknown;
  off(event: "sample", listener: (s: Snapshot) => void): unknown;
}

/** Optional second source: the Docker monitor. */
export interface ContainerSource {
  getLatest(): ContainersSnapshot | null;
  on(event: "containers", listener: (s: ContainersSnapshot) => void): unknown;
  off(event: "containers", listener: (s: ContainersSnapshot) => void): unknown;
}

/** Optional third source: the alert engine. */
export interface AlertSource {
  snapshot(): AlertsSnapshot;
  on(event: "change", listener: (s: AlertsSnapshot) => void): unknown;
  off(event: "change", listener: (s: AlertsSnapshot) => void): unknown;
}

export interface HubOptions {
  /** How often dead connections are checked for. */
  heartbeatMs: number;
  /** If a client has more than this queued (slow network), it skips samples until it catches up. */
  maxBufferedBytes: number;
}

const OPEN = 1; // WebSocket.OPEN

/**
 * Keeps track of every connected browser and pushes each new sample to all of them.
 *
 * Publish/subscribe: the Collector doesn't know the hub exists, it just emits "sample".
 * The hub subscribes to that event and fans the message out to every socket.
 */
export class LiveHub {
  private clients = new Map<WebSocket, { alive: boolean }>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(
    private readonly source: SampleSource,
    private readonly opts: HubOptions = { heartbeatMs: 30_000, maxBufferedBytes: 1024 * 1024 },
    private readonly containers: ContainerSource | null = null,
    private readonly alerts: AlertSource | null = null,
  ) {}

  get viewers(): number {
    return this.clients.size;
  }

  start(): void {
    this.source.on("sample", this.onSample);
    this.containers?.on("containers", this.onContainers);
    this.alerts?.on("change", this.onAlerts);
    this.heartbeat = setInterval(() => this.checkAlive(), this.opts.heartbeatMs);
  }

  stop(): void {
    this.source.off("sample", this.onSample);
    this.containers?.off("containers", this.onContainers);
    this.alerts?.off("change", this.onAlerts);
    if (this.heartbeat) clearInterval(this.heartbeat);
    // 1001 = "going away": tells browsers this is a planned shutdown, so they reconnect later.
    for (const socket of this.clients.keys()) socket.close(1001, "Server shutting down");
    this.clients.clear();
  }

  /** Called for every new WebSocket connection. */
  add(socket: WebSocket): void {
    this.clients.set(socket, { alive: true });

    socket.on("pong", () => {
      const state = this.clients.get(socket);
      if (state) state.alive = true;
    });

    socket.on("message", (raw) => {
      const msg = parseClientMessage(raw.toString());
      if (msg?.type === "ping") this.send(socket, JSON.stringify({ type: "pong", t: msg.t } satisfies ServerMessage));
    });

    socket.on("close", () => {
      this.clients.delete(socket);
      this.broadcast({ type: "viewers", count: this.viewers });
    });

    // Don't make a new viewer wait up to 2 s: send the latest sample right away.
    const latest = this.source.getLatest();
    if (latest) this.send(socket, JSON.stringify({ type: "sample", data: latest, viewers: this.viewers }));
    const containers = this.containers?.getLatest();
    if (containers) this.send(socket, JSON.stringify({ type: "containers", data: containers } satisfies ServerMessage));
    if (this.alerts) this.send(socket, JSON.stringify({ type: "alerts", data: this.alerts.snapshot() } satisfies ServerMessage));
    this.broadcast({ type: "viewers", count: this.viewers }, socket);
  }

  // Arrow function so `this` still points to the hub when the Collector calls it.
  private onSample = (snapshot: Snapshot): void => {
    this.broadcast({ type: "sample", data: snapshot, viewers: this.viewers });
  };

  private onContainers = (snapshot: ContainersSnapshot): void => {
    this.broadcast({ type: "containers", data: snapshot });
  };

  private onAlerts = (snapshot: AlertsSnapshot): void => {
    this.broadcast({ type: "alerts", data: snapshot });
  };

  /** Serializes the message ONCE and sends the same string to every client. */
  private broadcast(message: ServerMessage, except?: WebSocket): void {
    const payload = JSON.stringify(message);
    for (const socket of this.clients.keys()) {
      if (socket !== except) this.send(socket, payload);
    }
  }

  private send(socket: WebSocket, payload: string): void {
    if (socket.readyState !== OPEN) return;
    // Backpressure: if this client can't keep up, drop this sample for it instead of
    // letting its queue grow forever in the server's memory. The next sample replaces it anyway.
    if (socket.bufferedAmount > this.opts.maxBufferedBytes) return;
    socket.send(payload);
  }

  /**
   * Heartbeat: a laptop that goes to sleep never says goodbye, so its socket would stay
   * "open" forever. Every interval we ping everyone; whoever didn't answer the previous
   * ping is considered dead and terminated.
   */
  checkAlive(): void {
    for (const [socket, state] of this.clients) {
      if (!state.alive) {
        socket.terminate();
        this.clients.delete(socket);
        continue;
      }
      state.alive = false;
      socket.ping();
    }
  }
}
