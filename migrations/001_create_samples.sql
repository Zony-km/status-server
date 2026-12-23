-- One row per persisted sample (every PERSIST_INTERVAL_MS, 10 s by default).
-- At 10 s that is 8,640 rows per day, ~60k for 7 days of retention: tiny for PostgreSQL.
CREATE TABLE samples (
    -- The primary key creates a B-tree index on ts, which is exactly what
    -- "give me the last N hours" queries need.
    ts              timestamptz PRIMARY KEY,
    cpu_usage       real    NOT NULL,   -- percentage, 0-100
    load_1m         real    NOT NULL,
    mem_used_bytes  bigint  NOT NULL,
    mem_total_bytes bigint  NOT NULL,
    swap_used_bytes bigint  NOT NULL,
    cpu_temp_c      real,               -- NULL when there is no sensor (VMs, Macs)
    nvme_temp_c     real
);
