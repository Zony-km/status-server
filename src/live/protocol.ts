import type { AlertsSnapshot } from "../alerts/types.js";
import type { ContainersSnapshot } from "../docker/types.js";
import type { Snapshot } from "../types.js";

/**
 * Every message on the WebSocket is a JSON object with a "type" field.
 * TypeScript's discriminated unions let both sides switch on `type` safely.
 */

/** Server → browser */
export type ServerMessage =
  | { type: "sample"; data: Snapshot; viewers: number } // a new metrics sample
  | { type: "containers"; data: ContainersSnapshot } // Docker containers changed (every few seconds)
  | { type: "alerts"; data: AlertsSnapshot } // an alert fired, resolved or changed value
  | { type: "viewers"; count: number } // someone connected or disconnected
  | { type: "pong"; t: number }; // reply to a client ping, echoing its timestamp

/** Browser → server */
export type ClientMessage = { type: "ping"; t: number }; // used by the browser to measure latency

/**
 * Never trust what arrives from the network: anything that isn't a well-formed
 * ClientMessage is rejected (returns null) instead of crashing the server.
 */
export function parseClientMessage(raw: string): ClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const msg = value as Record<string, unknown>;
  if (msg.type === "ping" && typeof msg.t === "number" && Number.isFinite(msg.t)) {
    return { type: "ping", t: msg.t };
  }
  return null;
}
