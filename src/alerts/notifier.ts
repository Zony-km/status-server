import type { FastifyBaseLogger } from "fastify";
import type { AlertEvent, AlertsSnapshot } from "./types.js";

export interface Notifier {
  send(event: AlertEvent): void;
  /** Waits until queued messages are sent (or the timeout passes). Used on shutdown. */
  flush(timeoutMs: number): Promise<void>;
  status(): AlertsSnapshot["notifier"];
}

/** Used when no webhook is configured: alerts still show in the dashboard, they just aren't sent anywhere. */
export class LogNotifier implements Notifier {
  constructor(private readonly log: FastifyBaseLogger) {}
  send(e: AlertEvent) {
    this.log.info(`[alert] ${e.kind.toUpperCase()} ${e.title}: ${e.detail}`);
  }
  async flush() {}
  status() {
    return { status: "disabled" as const };
  }
}

const WEBHOOK_URL = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export function isDiscordWebhookUrl(url: string): boolean {
  return WEBHOOK_URL.test(url);
}

const COLORS = { critical: 0xf2555a, warning: 0xf5b942, resolved: 0x3ecf8e, info: 0x338ced };

/** Builds the JSON body Discord expects for one alert event. */
export function buildDiscordPayload(e: AlertEvent, hostname: string) {
  const prefix =
    e.kind === "resolved"
      ? "🟢 RESOLVED"
      : e.kind === "info"
        ? "ℹ️ INFO"
        : `${e.severity === "critical" ? "🔴" : "🟠"} ${e.kind === "reminder" ? "STILL FIRING" : "FIRING"}`;
  const color = e.kind === "resolved" ? COLORS.resolved : e.kind === "info" ? COLORS.info : COLORS[e.severity as "critical" | "warning"];
  return {
    username: "zony-status",
    // Never let an alert ping @everyone or a role, whatever text ends up in it.
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: `${prefix} · ${e.title}`.slice(0, 256), // Discord's embed title limit
        description: e.detail.slice(0, 4000),
        color,
        timestamp: e.createdAt,
        footer: { text: hostname },
      },
    ],
  };
}

export interface DiscordOptions {
  maxAttempts: number;
  /** Minimum pause between messages, to stay well below Discord's rate limits. */
  minGapMs: number;
  sleep: (ms: number) => Promise<void>;
  /** Only tests turn this off, to point the notifier at a fake local server. */
  validateUrl: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Sends events to a Discord webhook, one at a time, in order.
 *  - 429 (rate limited): waits exactly `retry_after` seconds, then retries.
 *  - 5xx / network errors: retries with exponential backoff (1 s, 2 s, 4 s...).
 *  - 401 / 403 / 404: the webhook was deleted or the URL is wrong. Discord asks clients
 *    to stop using such webhooks, so we stop sending and report it in the dashboard.
 * The URL contains a secret token, so it is never written to the logs.
 */
export class DiscordNotifier implements Notifier {
  private queue: AlertEvent[] = [];
  private draining: Promise<void> | null = null;
  private disabledReason: string | null = null;
  private lastError: string | null = null;
  private readonly opts: DiscordOptions;

  constructor(
    private readonly url: string,
    private readonly hostname: () => string,
    private readonly log: FastifyBaseLogger,
    opts: Partial<DiscordOptions> = {},
  ) {
    this.opts = { maxAttempts: 5, minGapMs: 1000, sleep: defaultSleep, validateUrl: true, ...opts };
    if (this.opts.validateUrl && !isDiscordWebhookUrl(url)) {
      this.disabledReason = "DISCORD_WEBHOOK_URL doesn't look like a Discord webhook URL";
    }
  }

  status(): AlertsSnapshot["notifier"] {
    if (this.disabledReason) return { status: "error", error: this.disabledReason };
    if (this.lastError) return { status: "error", error: this.lastError };
    return { status: "ok" };
  }

  send(event: AlertEvent): void {
    if (this.disabledReason) return;
    this.queue.push(event);
    if (this.queue.length > 50) this.queue.shift(); // something is very wrong: keep the newest 50
    this.draining ??= this.drain().finally(() => (this.draining = null));
  }

  async flush(timeoutMs: number): Promise<void> {
    if (!this.draining) return;
    // Real time on purpose (not opts.sleep, which tests speed up): this is a deadline.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)));
    await Promise.race([this.draining, deadline]);
    clearTimeout(timer);
  }

  private async drain(): Promise<void> {
    while (this.queue.length && !this.disabledReason) {
      await this.deliver(this.queue[0]!);
      this.queue.shift();
      if (this.queue.length) await this.opts.sleep(this.opts.minGapMs);
    }
  }

  private async deliver(event: AlertEvent): Promise<void> {
    const body = JSON.stringify(buildDiscordPayload(event, this.hostname()));
    for (let attempt = 1; attempt <= this.opts.maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetch(this.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        this.lastError = "Can't reach Discord (network error)";
        await this.opts.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }

      if (res.ok) {
        this.lastError = null;
        return;
      }
      if (res.status === 429) {
        const data = (await res.json().catch(() => ({}))) as { retry_after?: number };
        const seconds = data.retry_after ?? Number(res.headers.get("retry-after") ?? 1);
        this.log.warn(`Discord rate limit: waiting ${seconds} s`);
        await this.opts.sleep(Math.min(60_000, Math.max(0, seconds) * 1000));
        continue;
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        this.disabledReason = `Discord rejected the webhook (HTTP ${res.status}). It was probably deleted: create a new one and update DISCORD_WEBHOOK_URL.`;
        this.queue.length = 0;
        this.log.error(this.disabledReason);
        return;
      }
      if (res.status >= 500) {
        this.lastError = `Discord error (HTTP ${res.status})`;
        await this.opts.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      // Any other 4xx means our message is invalid: retrying would fail the same way.
      this.lastError = `Discord refused the message (HTTP ${res.status})`;
      this.log.error(`${this.lastError}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
      return;
    }
    this.log.error(`Giving up on alert "${event.title}" after ${this.opts.maxAttempts} attempts`);
  }
}
