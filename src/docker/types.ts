// ---------- The subset of the Docker Engine API we read ----------

/** One item of GET /containers/json?all=true */
export interface DockerContainer {
  Id: string;
  Names: string[]; // e.g. ["/coolify-proxy"]
  Image: string;
  State: string; // running | exited | restarting | paused | created | dead
  Status: string; // human text, e.g. "Up 3 hours (healthy)" or "Exited (137) 2 days ago"
  Labels?: Record<string, string>;
  /** Added in newer API versions (Docker 29+). Older daemons omit it. */
  Health?: { Status: string; FailingStreak?: number };
}

/** The parts of GET /containers/{id}/stats?stream=false&one-shot=true we use */
export interface DockerStats {
  cpu_stats: {
    cpu_usage: { total_usage: number };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  memory_stats: {
    usage?: number;
    limit?: number;
    stats?: { inactive_file?: number; total_inactive_file?: number };
  };
}

// ---------- What our API exposes ----------

export type Health = "healthy" | "unhealthy" | "starting" | "none";

export interface ContainerInfo {
  id: string; // short ID (12 chars), like `docker ps`
  name: string;
  image: string;
  state: string;
  health: Health;
  status: string;
  /** Same scale as `docker stats`: 100% = one full core. Null when not running or on the first sample. */
  cpuPercent: number | null;
  memUsedBytes: number | null;
  memLimitBytes: number | null;
}

export interface ContainersSnapshot {
  status: "ok" | "error";
  error?: string;
  timestamp: string;
  containers: ContainerInfo[];
}
