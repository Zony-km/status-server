# zony-status

Real-time monitoring dashboard for my home server (`zony-server`), deployed with **Coolify**.

It reads metrics straight from the Linux kernel (`/proc` and `/sys`), with no monitoring libraries: total and per-core CPU, load average, RAM and swap, disks, temperatures and uptime. Live metrics are **pushed to the browser over WebSockets**, samples are stored in **PostgreSQL** and shown as history charts (1 h, 6 h, 24 h and 7 days), and every **Docker container** on the host is listed with its health, CPU and memory, read through a locked-down socket proxy.

**Stack:** TypeScript · Node.js 24 · Fastify · WebSockets · PostgreSQL 18 · Chart.js · Docker (multi-stage) · socket-proxy · Coolify

## Architecture

```
                                 "sample" event
/proc, /sys (kernel) ──► Collector (every 2 s) ──► LiveHub ══ WebSocket /ws ══► Web UI (live cards)
                              │                                                    ▲
                              ▼                                                    │ REST /api/history
                         Recorder (every 10 s) ──► PostgreSQL ─── aggregated ──────┘
                              └── deletes rows older than RETENTION_DAYS (hourly)

/var/run/docker.sock ──► docker-proxy (2 read-only routes) ──► DockerMonitor (every 5 s) ──► LiveHub ══► Web UI (containers)
```

- `src/metrics/` — one module per metric; each one separates *parsing* (a pure, tested function) from *reading* the file.
- `src/metrics/collector.ts` — takes periodic samples, keeps the latest one and emits a `sample` event; the API never reads `/proc` directly.
- `src/live/hub.ts` — publish/subscribe hub: pushes every sample to all connected browsers (serialized once), drops samples for slow clients (backpressure) and terminates dead connections with a ping/pong heartbeat.
- `src/live/protocol.ts` — typed WebSocket messages; anything a client sends is validated before use.
- `src/docker/` — minimal Docker Engine API client and monitor: lists containers, reads one-shot stats for running ones and computes CPU and memory with the same formulas as `docker stats`.
- `src/history/recorder.ts` — persists a sample every 10 s and prunes old rows.
- `src/history/query.ts` — groups samples into time buckets with `date_bin()`, keeping both the average and the peak.
- `src/db/migrate.ts` — minimal migration runner: numbered `.sql` files in `migrations/`, applied once each, inside a transaction, guarded by an advisory lock.
- `public/index.html` — framework-free UI; Chart.js is served from `node_modules` (no CDN).

**Resilience:**
- If PostgreSQL is down, live metrics keep working, `/api/history` returns `503`, and the app reconnects with exponential backoff (1 s → 30 s).
- If the WebSocket drops (server restart, redeploy, sleep), the browser reconnects with exponential backoff plus random jitter; after 3 failed attempts it falls back to polling `/api/metrics` until the live connection is back.

## Endpoints

| Route | Description |
|---|---|
| `GET /` | Web dashboard |
| `GET /ws` | WebSocket: pushes `sample`, `viewers` and `pong` messages (see `src/live/protocol.ts`) |
| `GET /api/metrics` | Latest sample as JSON (polling fallback, scripts) |
| `GET /api/history?range=1h\|6h\|24h\|7d` | Aggregated history (`400` for an invalid range) |
| `GET /api/containers` | Latest container list with health, CPU and memory |
| `GET /health` | `200` if the collector is alive, `503` otherwise; also reports `database`, `docker` and live `viewers` |

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `SAMPLE_INTERVAL_MS` | `2000` | Live sampling interval |
| `PERSIST_INTERVAL_MS` | `10000` | How often a sample is written to PostgreSQL |
| `RETENTION_DAYS` | `7` | Samples older than this are deleted |
| `DISKS` | `Container:/` | Disks to measure, format `Name:/path,Other:/path` |
| `HOSTNAME_FILE` | `/host/etc/hostname` | File containing the host's name |
| `PROC_PATH` / `SYS_PATH` | `/proc` / `/sys` | Kernel paths |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | — | PostgreSQL connection. History is disabled when `PGHOST` is unset |
| `DOCKER_HOST` | — | Docker API URL (the socket proxy). Container monitoring is disabled when unset |
| `DOCKER_INTERVAL_MS` | `5000` | How often containers are polled |

In production (`docker-compose.yml`), two variables must be set in Coolify:
- `POSTGRES_PASSWORD` — a random secret (`openssl rand -hex 32`)
- `DOCKER_GID` — the host's docker group ID (`getent group docker | cut -d: -f3`)

## Development

`/proc` doesn't exist on macOS, so on a Mac the app runs inside Docker (OrbStack):

```bash
docker compose -f docker-compose.dev.yml up --build
# http://localhost:3000  (shows the metrics of the OrbStack VM)
```

Tests and type checking (with Node installed):

```bash
npm install
npm test            # unit tests; database tests are skipped
npm run typecheck
```

Database integration tests run when a PostgreSQL is reachable:

```bash
PGHOST=localhost PGUSER=zony PGPASSWORD=... PGDATABASE=zony_status npm test
```

## Container security

- The app runs as a non-root user (`USER node`), with a read-only filesystem, no Linux *capabilities* and `no-new-privileges`.
- To measure disks, it only mounts one empty folder from each disk, read-only.
- PostgreSQL is not exposed outside the Docker network; its password lives in Coolify, not in the repo.
- **The Docker socket is never mounted in the app.** Access to it is equivalent to root on the host, so only [wollomatic/socket-proxy](https://github.com/wollomatic/socket-proxy) gets it. The proxy:
  - allows exactly two `GET` routes: `/containers/json` and `/containers/<64-hex-id>/stats`; every other route and method is rejected (notably `/containers/<id>/json`, which would expose every container's environment variables and secrets);
  - only accepts requests from the `zony-status` hostname (resolved per request, so redeploys keep working);
  - runs as `nobody` with only the docker group, read-only, with no capabilities, `no-new-privileges` and a 64 MB memory cap;
  - is never published on a host port.

## Roadmap

- [x] **Phase 1** — Kernel metrics, REST API and web dashboard
- [x] **Phase 2** — History in PostgreSQL and charts
- [x] **Phase 3** — Real-time updates with WebSockets
- [x] **Phase 4** — Docker container status (through a *socket proxy*)
- [ ] **Phase 5** — Discord alerts
- [ ] **Phase 6** — CI with GitHub Actions (tests before every deploy)
- [ ] **Phase 7** — Custom domain + Cloudflare Tunnel + login
