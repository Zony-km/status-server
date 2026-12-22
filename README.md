# zony-status

Real-time monitoring dashboard for my home server (`zony-server`), deployed with **Coolify**.

It reads metrics straight from the Linux kernel (`/proc` and `/sys`), with no monitoring libraries: total and per-core CPU, load average, RAM and swap, disks, temperatures and uptime.

**Stack:** TypeScript · Node.js 24 · Fastify · Docker (multi-stage) · Coolify

## Architecture

```
/proc, /sys (kernel) ──► Collector (samples every 2 s) ──► REST API (Fastify) ──► Web UI
```

- `src/metrics/` — one module per metric; each one separates *parsing* (a pure, tested function) from *reading* the file.
- `src/metrics/collector.ts` — takes periodic samples and keeps the latest one; the API never reads `/proc` directly.
- `public/index.html` — framework-free UI.

## Endpoints

| Route | Description |
|---|---|
| `GET /` | Web dashboard |
| `GET /api/metrics` | Latest sample as JSON |
| `GET /health` | `200` if the collector is alive, `503` otherwise |

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `SAMPLE_INTERVAL_MS` | `2000` | How often a sample is taken |
| `DISKS` | `Container:/` | Disks to measure, format `Name:/path,Other:/path` |
| `HOSTNAME_FILE` | `/host/etc/hostname` | File containing the host's name |
| `PROC_PATH` / `SYS_PATH` | `/proc` / `/sys` | Kernel paths |

## Development

`/proc` doesn't exist on macOS, so on a Mac the app is tested inside Docker (OrbStack):

```bash
docker build -t zony-status .
docker run --rm -p 3000:3000 zony-status
# http://localhost:3000  (shows the metrics of the OrbStack VM)
```

Tests and type checking (on the Mac, with Node installed):

```bash
npm install
npm test
npm run typecheck
```

## Container security

- Runs as a non-root user (`USER node`), with a read-only filesystem, no Linux *capabilities* and `no-new-privileges`.
- To measure disks, it only mounts one empty folder from each disk, read-only.

## Roadmap

- [x] **Phase 1** — Kernel metrics, REST API and web dashboard
- [ ] **Phase 2** — History in PostgreSQL and charts
- [ ] **Phase 3** — Real-time updates with WebSockets
- [ ] **Phase 4** — Docker container status (through a *socket proxy*)
- [ ] **Phase 5** — Discord alerts
- [ ] **Phase 6** — CI with GitHub Actions (tests before every deploy)
- [ ] **Phase 7** — Custom domain + Cloudflare Tunnel + login
