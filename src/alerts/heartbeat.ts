import type { FastifyBaseLogger } from "fastify";

/**
 * Optional "dead man's switch". The server can't tell you it lost power: it's off.
 * So it pings an external service (e.g. healthchecks.io) every minute while everything
 * is healthy; if the pings STOP, that service alerts you. Set HEARTBEAT_URL to enable it.
 */
export class Heartbeat {
  private timer: NodeJS.Timeout | null = null;
  private failing = false;

  constructor(
    private readonly url: string,
    private readonly intervalMs: number,
    private readonly isHealthy: () => boolean,
    private readonly log: FastifyBaseLogger,
  ) {}

  start(): void {
    void this.beat();
    this.timer = setInterval(() => void this.beat(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async beat(): Promise<void> {
    // If the app itself is broken, staying silent IS the alert.
    if (!this.isHealthy()) return;
    try {
      const res = await fetch(this.url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (this.failing) this.log.info("Heartbeat delivered again");
      this.failing = false;
    } catch (err) {
      if (!this.failing) this.log.warn(`Heartbeat failed: ${(err as Error).message}`);
      this.failing = true;
    }
  }
}
