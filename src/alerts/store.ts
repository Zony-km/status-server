import type { Pool } from "../db/pool.js";
import type { AlertEvent, FiringAlert } from "./types.js";

/**
 * Where alert state and history are kept. The engine works the same with either
 * implementation: in memory (no database configured) or PostgreSQL.
 */
export interface AlertStore {
  loadFiring(): Promise<FiringAlert[]>;
  saveFiring(alert: FiringAlert): Promise<void>;
  deleteFiring(key: string): Promise<void>;
  addEvent(event: AlertEvent): Promise<void>;
  recentEvents(limit: number): Promise<AlertEvent[]>;
  pruneEvents(olderThanDays: number): Promise<void>;
}

export class MemoryAlertStore implements AlertStore {
  private firing = new Map<string, FiringAlert>();
  private events: AlertEvent[] = [];

  async loadFiring() {
    return [...this.firing.values()];
  }
  async saveFiring(alert: FiringAlert) {
    this.firing.set(alert.key, alert);
  }
  async deleteFiring(key: string) {
    this.firing.delete(key);
  }
  async addEvent(event: AlertEvent) {
    this.events.unshift(event);
    this.events.length = Math.min(this.events.length, 200);
  }
  async recentEvents(limit: number) {
    return this.events.slice(0, limit);
  }
  async pruneEvents() {}
}

interface StateRow {
  key: string;
  title: string;
  severity: FiringAlert["severity"];
  detail: string;
  fired_at: Date;
  last_notified_at: Date;
}
interface EventRow {
  key: string;
  title: string;
  severity: AlertEvent["severity"];
  kind: AlertEvent["kind"];
  detail: string;
  created_at: Date;
}

export class PgAlertStore implements AlertStore {
  constructor(private readonly pool: Pool) {}

  async loadFiring(): Promise<FiringAlert[]> {
    const { rows } = await this.pool.query<StateRow>("SELECT * FROM alert_state");
    return rows.map((r) => ({
      key: r.key,
      title: r.title,
      severity: r.severity,
      detail: r.detail,
      firedAt: r.fired_at.toISOString(),
      lastNotifiedAt: r.last_notified_at.toISOString(),
    }));
  }

  /** Upsert: insert the alert, or update it if the key already exists. */
  async saveFiring(a: FiringAlert): Promise<void> {
    await this.pool.query(
      `INSERT INTO alert_state (key, title, severity, detail, fired_at, last_notified_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (key) DO UPDATE
         SET title = EXCLUDED.title, severity = EXCLUDED.severity, detail = EXCLUDED.detail,
             fired_at = EXCLUDED.fired_at, last_notified_at = EXCLUDED.last_notified_at`,
      [a.key, a.title, a.severity, a.detail, a.firedAt, a.lastNotifiedAt],
    );
  }

  async deleteFiring(key: string): Promise<void> {
    await this.pool.query("DELETE FROM alert_state WHERE key = $1", [key]);
  }

  async addEvent(e: AlertEvent): Promise<void> {
    await this.pool.query(
      "INSERT INTO alert_events (key, title, severity, kind, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [e.key, e.title, e.severity, e.kind, e.detail, e.createdAt],
    );
  }

  async recentEvents(limit: number): Promise<AlertEvent[]> {
    const { rows } = await this.pool.query<EventRow>(
      "SELECT key, title, severity, kind, detail, created_at FROM alert_events ORDER BY created_at DESC, id DESC LIMIT $1",
      [limit],
    );
    return rows.map((r) => ({
      key: r.key,
      title: r.title,
      severity: r.severity,
      kind: r.kind,
      detail: r.detail,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async pruneEvents(olderThanDays: number): Promise<void> {
    await this.pool.query("DELETE FROM alert_events WHERE created_at < now() - make_interval(days => $1)", [olderThanDays]);
  }
}
