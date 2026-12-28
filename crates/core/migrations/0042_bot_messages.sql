-- Inter-agent messaging and collaboration lineage.
-- Records messages, handoffs, replies, and status checks exchanged between bots/agents,
-- and tracks who summoned a run plus its collaboration depth for loop protection.

CREATE TABLE IF NOT EXISTS bot_messages (
    id              TEXT PRIMARY KEY,
    from_bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    to_bot_id       TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL,          -- message | handoff | status_check | reply
    subject         TEXT,
    body            TEXT NOT NULL DEFAULT '',
    from_thread_id  TEXT,
    to_thread_id    TEXT,
    to_run_id       TEXT,
    depth           INTEGER NOT NULL DEFAULT 0,
    created_at_ms   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_messages_recent
    ON bot_messages(created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_bot_messages_pair
    ON bot_messages(from_bot_id, to_bot_id, created_at_ms DESC);

ALTER TABLE bot_runs ADD COLUMN summoned_by_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL;
ALTER TABLE bot_runs ADD COLUMN collab_depth INTEGER NOT NULL DEFAULT 0;
