-- Alerts that are firing right now. Persisted so a redeploy doesn't forget them
-- (and doesn't send them to Discord again as if they were new).
CREATE TABLE alert_state (
    key              text PRIMARY KEY,
    title            text        NOT NULL,
    severity         text        NOT NULL CHECK (severity IN ('warning', 'critical')),
    detail           text        NOT NULL,
    fired_at         timestamptz NOT NULL,
    last_notified_at timestamptz NOT NULL
);

-- History of everything that was notified, shown in the dashboard's "Recent" list.
CREATE TABLE alert_events (
    id         bigserial   PRIMARY KEY,
    key        text        NOT NULL,
    title      text        NOT NULL,
    severity   text        NOT NULL CHECK (severity IN ('warning', 'critical', 'info')),
    kind       text        NOT NULL CHECK (kind IN ('firing', 'resolved', 'reminder', 'info')),
    detail     text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- "Latest N events" is the only query on this table.
CREATE INDEX alert_events_created_at_idx ON alert_events (created_at DESC);
