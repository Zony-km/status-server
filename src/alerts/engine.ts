import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";
import type { Notifier } from "./notifier.js";
import { evaluateRules, type Observation, type Thresholds } from "./rules.js";
import { MemoryAlertStore, type AlertStore } from "./store.js";
import type { AlertEvent, AlertsSnapshot, FiringAlert, Severity } from "./types.js";

export interface EngineOptions {
  thresholds: Thresholds;
  /** If an alert is still firing after this long, it's notified again (once per period). */
  reminderMs: number;
  /** Injected clock: real Date.now() in the app, a fake one in tests. */
  now?: () => number;
  log: FastifyBaseLogger;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1 };

/** "3725000" -> "1 h 2 min" */
export function formatDuration(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (totalMin < 1) return "less than a minute";
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  return [d && `${d} d`, h && `${h} h`, m && `${m} min`].filter(Boolean).join(" ");
}

/**
 * The alert state machine. For every alert key:
 *
 *      condition true            held for `forMs`
 *   OK ──────────────► PENDING ──────────────────► FIRING ──┐ (reminder every reminderMs)
 *    ▲                    │ condition false            │    ◄┘
 *    └────────────────────┘ (silently)                 │ condition false
 *    ▲                                                 ▼
 *    └──────────────────────────────────────────── RESOLVED (notified)
 *
 * Only FIRING, RESOLVED and reminders produce notifications. PENDING is what makes
 * a 3-second spike harmless.
 */
export class AlertEngine extends EventEmitter<{ change: [AlertsSnapshot] }> {
  private pending = new Map<string, number>(); // key -> since (ms)
  private firing = new Map<string, FiringAlert>();
  private recent: AlertEvent[] = [];
  private seenRunning = new Set<string>();
  private store: AlertStore = new MemoryAlertStore();
  private writes: Promise<void> = Promise.resolve();
  private pruneTimer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(
    private readonly notifier: Notifier,
    private readonly opts: EngineOptions,
  ) {
    super();
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    this.pruneTimer = setInterval(() => this.persist((s) => s.pruneEvents(30)), 60 * 60 * 1000);
  }

  stop(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
  }

  /** Arrow function so it can be handed to the rules as a callback. */
  private isOn = (key: string): boolean => this.pending.has(key) || this.firing.has(key);

  snapshot(): AlertsSnapshot {
    return {
      active: [...this.firing.values()].sort(
        (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.firedAt.localeCompare(b.firedAt),
      ),
      recent: this.recent.slice(0, 15),
      notifier: this.notifier.status(),
    };
  }

  /** Runs every rule against the latest data and advances each alert's state machine. */
  evaluate(obs: Observation): void {
    const now = this.now();
    let changed = false;

    for (const e of evaluateRules(obs, this.opts.thresholds, this.isOn, this.seenRunning)) {
      const firing = this.firing.get(e.key);

      if (e.active) {
        if (firing) {
          // Already firing: keep the live value fresh for the dashboard, maybe send a reminder.
          if (firing.detail !== e.detail) {
            firing.detail = e.detail;
            changed = true;
          }
          if (now - Date.parse(firing.lastNotifiedAt) >= this.opts.reminderMs) {
            firing.lastNotifiedAt = new Date(now).toISOString();
            const since = formatDuration(now - Date.parse(firing.firedAt));
            this.record({ ...e, kind: "reminder", detail: `${e.detail} · firing for ${since}` }, now);
            this.persist((s) => s.saveFiring({ ...firing }));
            changed = true;
          }
          continue;
        }

        if (!this.pending.has(e.key)) this.pending.set(e.key, now); // OK -> PENDING
        if (now - this.pending.get(e.key)! >= e.forMs) {
          // PENDING -> FIRING
          this.pending.delete(e.key);
          const iso = new Date(now).toISOString();
          const alert: FiringAlert = { key: e.key, title: e.title, severity: e.severity, detail: e.detail, firedAt: iso, lastNotifiedAt: iso };
          this.firing.set(e.key, alert);
          this.record({ ...e, kind: "firing" }, now);
          this.persist((s) => s.saveFiring({ ...alert }));
          changed = true;
        }
      } else {
        this.pending.delete(e.key); // PENDING -> OK, silently
        if (firing) {
          // FIRING -> RESOLVED
          this.firing.delete(e.key);
          const lasted = formatDuration(now - Date.parse(firing.firedAt));
          this.record({ key: e.key, title: firing.title, severity: firing.severity, kind: "resolved", detail: `${e.detail} · was firing for ${lasted}` }, now);
          this.persist((s) => s.deleteFiring(e.key));
          changed = true;
        }
      }
    }

    if (changed) this.emit("change", this.snapshot());
  }

  /** One-off informational notice, e.g. "the server is back online". */
  info(title: string, detail: string): void {
    this.record({ key: `info:${title}`, title, severity: "info", kind: "info", detail }, this.now());
    this.emit("change", this.snapshot());
  }

  /**
   * Switches from the in-memory store to PostgreSQL once the database is ready:
   *  - alerts that were firing before a restart are restored WITHOUT notifying again;
   *    if their condition cleared meanwhile, the next evaluation resolves them normally
   *  - anything that happened before the database was ready is written to it
   */
  async attachStore(store: AlertStore): Promise<void> {
    await this.writes; // let in-memory writes finish before reading them back
    const memory = this.store;
    // Only switch stores at the very end: if the database fails halfway, the app retries
    // this whole method, and nothing must have been copied twice.
    for (const saved of await store.loadFiring()) {
      if (this.firing.has(saved.key)) continue;
      this.firing.set(saved.key, saved);
      // A restored container alert must be re-checked even if that container is gone now,
      // otherwise it could never resolve.
      const container = saved.key.match(/^container-(?:unhealthy|down):(.+)$/);
      if (container) this.seenRunning.add(container[1]!);
    }
    for (const alert of this.firing.values()) await store.saveFiring(alert);
    const recent = await store.recentEvents(15);
    if (memory !== store) {
      for (const e of [...(await memory.recentEvents(200))].reverse()) await store.addEvent(e);
    }
    this.store = store;
    this.recent = await store.recentEvents(15).catch(() => recent);
    this.emit("change", this.snapshot());
  }

  private record(e: Omit<AlertEvent, "createdAt">, now: number): void {
    const event: AlertEvent = { ...e, createdAt: new Date(now).toISOString() };
    this.recent.unshift(event);
    this.recent.length = Math.min(this.recent.length, 15);
    this.notifier.send(event);
    this.persist((s) => s.addEvent(event));
  }

  /** Database writes run one after another, in order, and never crash the app. */
  private persist(write: (store: AlertStore) => Promise<void>): void {
    const store = this.store;
    this.writes = this.writes.then(() => write(store)).catch((err) => this.opts.log.error({ err }, "Failed to save alert state"));
  }

  /** Resolves when every pending database write has finished (used by tests and on shutdown). */
  idle(): Promise<void> {
    return this.writes;
  }
}

/**
 * Decides what to say when the app starts and the newest sample in the database is old.
 * If the machine's uptime is shorter than the gap, the whole host was down (power cut,
 * reboot...). Otherwise only this app was stopped. Short gaps (redeploys) say nothing.
 */
export function describeDowntime(lastSampleMs: number, nowMs: number, uptimeSeconds: number, hostname: string) {
  const gapMs = nowMs - lastSampleMs;
  if (gapMs < 3 * 60_000) return null;
  const uptimeMs = uptimeSeconds * 1000;
  if (uptimeMs < gapMs) {
    return {
      title: "Server back online",
      detail: `${hostname} was offline: no data for ${formatDuration(gapMs)}. The host restarted ${formatDuration(uptimeMs)} ago.`,
    };
  }
  return {
    title: "Monitoring back online",
    detail: `zony-status wasn't recording for ${formatDuration(gapMs)}, but ${hostname} kept running.`,
  };
}
