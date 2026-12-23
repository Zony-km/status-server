import type { Pool } from "../db/pool.js";

/**
 * Each range is grouped into time "buckets" so every chart has ~120-340 points,
 * no matter whether it covers 1 hour or 7 days. Sending 60k raw rows to a browser
 * would be slow and wouldn't look any better.
 */
export const RANGES = {
  "1h": { seconds: 60 * 60, bucketSeconds: 30 },
  "6h": { seconds: 6 * 60 * 60, bucketSeconds: 2 * 60 },
  "24h": { seconds: 24 * 60 * 60, bucketSeconds: 5 * 60 },
  "7d": { seconds: 7 * 24 * 60 * 60, bucketSeconds: 30 * 60 },
} as const;

export type RangeKey = keyof typeof RANGES;
export const RANGE_KEYS = Object.keys(RANGES) as RangeKey[];

export interface HistoryPoint {
  /** Start of the bucket (ISO 8601). */
  t: string;
  cpu: number | null;
  cpuMax: number | null;
  mem: number | null;
  cpuTemp: number | null;
  cpuTempMax: number | null;
  nvmeTemp: number | null;
}

export interface HistoryResponse {
  range: RangeKey;
  bucketSeconds: number;
  points: HistoryPoint[];
}

interface Row {
  bucket: Date;
  cpu_avg: number | null;
  cpu_max: number | null;
  mem_pct: number | null;
  cpu_temp_avg: number | null;
  cpu_temp_max: number | null;
  nvme_temp_avg: number | null;
}

const round1 = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10);

export async function queryHistory(pool: Pool, range: RangeKey): Promise<HistoryResponse> {
  const { seconds, bucketSeconds } = RANGES[range];

  // date_bin() (PostgreSQL 14+) rounds each timestamp down to the start of its bucket.
  // We keep both the average and the peak: an average alone would hide short spikes.
  const { rows } = await pool.query<Row>(
    `SELECT date_bin(make_interval(secs => $1), ts, TIMESTAMPTZ '2000-01-01') AS bucket,
            avg(cpu_usage)                                              AS cpu_avg,
            max(cpu_usage)                                              AS cpu_max,
            avg(mem_used_bytes::float8 / NULLIF(mem_total_bytes, 0) * 100) AS mem_pct,
            avg(cpu_temp_c)                                             AS cpu_temp_avg,
            max(cpu_temp_c)                                             AS cpu_temp_max,
            avg(nvme_temp_c)                                            AS nvme_temp_avg
       FROM samples
      WHERE ts >= now() - make_interval(secs => $2)
      GROUP BY bucket
      ORDER BY bucket`,
    [bucketSeconds, seconds],
  );

  return {
    range,
    bucketSeconds,
    points: rows.map((r) => ({
      t: r.bucket.toISOString(),
      cpu: round1(r.cpu_avg),
      cpuMax: round1(r.cpu_max),
      mem: round1(r.mem_pct),
      cpuTemp: round1(r.cpu_temp_avg),
      cpuTempMax: round1(r.cpu_temp_max),
      nvmeTemp: round1(r.nvme_temp_avg),
    })),
  };
}
