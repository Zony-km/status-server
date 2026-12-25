export type Severity = "warning" | "critical";

/**
 * What a rule says about one alert key on one evaluation.
 * A rule only returns an Evaluation when it HAS data: if a sensor is missing or
 * Docker is unreachable, it returns nothing, and the engine leaves that alert as it was.
 * "No data" must never look like "all good".
 */
export interface Evaluation {
  /** Stable identity of the alert, e.g. "cpu-temp" or "container-unhealthy:postgres". */
  key: string;
  title: string;
  severity: Severity;
  /** Is the condition currently true? */
  active: boolean;
  /** Human-readable explanation with the current value. */
  detail: string;
  /** How long the condition must hold before the alert fires (avoids noise from short spikes). */
  forMs: number;
}

/** An alert that is currently firing. */
export interface FiringAlert {
  key: string;
  title: string;
  severity: Severity;
  detail: string;
  firedAt: string; // ISO 8601
  lastNotifiedAt: string; // ISO 8601
}

export type EventKind = "firing" | "resolved" | "reminder" | "info";

/** One notification-worthy event, stored as history and sent to Discord. */
export interface AlertEvent {
  key: string;
  title: string;
  severity: Severity | "info";
  kind: EventKind;
  detail: string;
  createdAt: string; // ISO 8601
}

/** What the dashboard receives. */
export interface AlertsSnapshot {
  active: FiringAlert[];
  recent: AlertEvent[];
  /** "ok", "disabled" (no webhook configured) or an error explaining why Discord isn't receiving alerts. */
  notifier: { status: "ok" | "disabled" | "error"; error?: string };
}
